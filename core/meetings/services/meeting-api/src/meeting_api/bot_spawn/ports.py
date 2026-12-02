"""Ports (Protocols) for the bot-spawn flow — the seams that let the SAME ``build_router`` /
``request_bot`` run with real adapters (SQLAlchemy + the runtime.v1 HTTP kernel) in production
and in-process fakes in tests.

``POST /bots`` talks to two collaborators (the parent ``meetings.request_bot``):

  * **the meeting store** — insert the ``Meeting`` row (status ``requested``), eager-create the
    ``MeetingSession`` keyed by the bot's ``connectionId``, and write the resolved ``bot_container_id``
    back once the kernel reports the workload name.
  * **the runtime kernel** — spawn the meeting-bot workload over ``runtime.v1`` (``POST /workloads``
    with a ``WorkloadSpec``), returning the workload id / name. Quota-exceeded surfaces 429.

Each is a ``typing.Protocol`` so the app depends on BEHAVIOR, not a concrete client. ``adapters.py``
supplies the production implementations; the module's tests supply in-process fakes.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Optional, Protocol, runtime_checkable


@runtime_checkable
class MeetingRepo(Protocol):
    """The DB side of ``POST /bots``: dedup, insert, eager session, container write-back.

    Mirrors the SQL the parent ``meetings.request_bot`` runs against ``meetings`` /
    ``meeting_sessions`` (recordings/notes live in ``meetings.data`` JSONB — no separate table).
    """

    async def find_active(self, user_id: int, platform: str, native_meeting_id: str) -> Optional[dict]:
        """The user's already-active/-requested meeting for ``(platform, native_id)`` (dedup
        boundary — a non-None result means ``POST /bots`` returns 409), or ``None``.

        ACTIVE = status in ``{requested, joining, awaiting_admission, active}`` (parent's non-terminal
        set; ``stopping`` is in-flight too — see ``_ACTIVE_STATUSES``)."""
        ...

    async def find_active_rows(
        self, user_id: int, platform: str, native_meeting_id: str
    ) -> list[dict]:
        """EVERY non-terminal row the user has for ``(platform, native_id)``, newest first.

        ``find_active`` answers "is this room taken?" and returns one row, which is all the POST
        dedup needs. The user STOP needs all of them: a stop means the MEETING, not one container.
        A second row on the same link is not hypothetical — it is the shape the auto-join sweep's
        duplicate guard exists for (a manual "Send bot now" plus a calendar import that failed to
        adopt it, live 2026-08-17) — and stopping only the newest left the sibling waiting in the
        lobby to walk in after the user had said no.

        ACTIVE here includes ``stopping``: a row already on its way out is still non-terminal, and
        the caller de-duplicates on the ``stop_requested`` flag rather than on status."""
        ...

    async def find_active_by_userdata(self, userdata_s3_path: str) -> Optional[dict]:
        """Any user's ACTIVE meeting whose spawn carried this ``userdata_s3_path``
        (``meeting.data.auth_userdata_path``), or ``None``. The per-identity serialization
        boundary for authenticated bots: one stored browser session = one Google identity =
        one live cookie jar, so a second concurrent spawn against the same path is refused
        (→ HTTP 409, ``AuthSessionBusy``) — running one identity from N containers/IPs at
        once is both an account-risk signal and a write-back race. Cross-user by design:
        the identity is deployment-scoped, not per-user."""
        ...

    async def find_latest(self, user_id: int, platform: str, native_meeting_id: str) -> Optional[dict]:
        """The user's meeting the link resolver READS for ``(platform, native_id)`` (§1.6): the live
        one, else the most recent that has started — never a future occurrence — or ``None``.
        ``continue_meeting`` reuses this row when it is TERMINAL (completed/failed)."""
        ...

    async def create_meeting(
        self, *, user_id: int, platform: str, native_meeting_id: str, data: dict
    ) -> dict:
        """Insert a ``Meeting`` row (status ``requested``) and return it as a dict (``id``,
        ``status``, ``created_at`` …) — the row the response is built from."""
        ...

    async def create_meeting_guarded(
        self,
        *,
        user_id: int,
        platform: str,
        native_meeting_id: str,
        data: dict,
        max_concurrent: Optional[int] = None,
        exclude_meeting_id: Optional[int] = None,
        claim_meeting_id: Optional[int] = None,
        claim_due: Optional[Any] = None,
    ) -> dict:
        """ATOMIC dedup + cap-check + insert — the TOCTOU-safe spawn primitive (ROB1/ROB2).

        A ``max_concurrent <= 0`` means the user's quota is DEPLETED (0 = no bots, never
        "unlimited"): raise ``MaxBotsExceeded`` immediately, before any of the steps below.
        Only ``max_concurrent=None`` (no cap provided) skips the cap gate.

        Performs, in a SINGLE transaction with NO yield point between the checks and the insert:
          0. with ``claim_meeting_id``: lock that row and re-read it — another user's or a missing
             row raises ``LookupError``, a row no longer on ``(platform, native_meeting_id)`` raises
             ``ClaimTargetMoved``; with ``claim_due`` too (the scheduler's
             ``auto_join.DueWindow``), a ``scheduled`` row the window no longer holds (moved or
             ended since the scheduler read it) raises ``ClaimNotDue``;
          1. dedup — if the user already has a LIVE row (``auto_join.LIVE_STATUSES``) for
             ``(platform, native_meeting_id)``, raise ``DuplicateMeeting`` (→ HTTP 409);
          2. cap — if ``max_concurrent`` is set and the user already has ``>= max_concurrent`` ACTIVE
             bots (``browser_session`` excluded; ``exclude_meeting_id`` not counted), raise
             ``MaxBotsExceeded`` (→ HTTP 429) carrying the count and the cap;
          3. claim or insert (§1.5):
             * with ``claim_meeting_id``: exactly that row moves ``scheduled`` → ``requested``
               through the status writer (``intake.status.write_status``), the spawn keys merged
               over its data and ``data.auto_join_last_attempt`` stamped with the send time; a row
               in any other status raises ``MeetingStopped``;
             * without: the planned (``idle``/``scheduled``) row the R1 ``join_now`` rule picks
               (``planned_claim``) is upgraded to ``requested`` in place, else a new ``Meeting`` row
               (status ``requested``) is inserted — never a future occurrence;
             and return the row as a dict.

        The real (SQLAlchemy) adapter takes the link's advisory lock first (the intake key,
        ``intake.adapters.take_link_lock``), then the per-user ``pg_advisory_xact_lock``, then the
        meeting row, and backstops dedup with the unique partial index on live rows; the in-memory
        fake performs the check+insert with no ``await`` between them so the race closes offline
        too."""
        ...

    async def reopen_meeting(
        self, *, meeting_id: int, data_patch: Optional[dict] = None
    ) -> dict:
        """Reset a TERMINAL meeting row back to ``requested`` for a continued run (``continue_meeting``):
        clear the prior terminal attribution, keep the row id (so transcripts/recordings keyed by it
        survive), and freeze the new session's service-selection facts. Returns the updated row."""
        ...

    async def create_session(self, *, meeting_id: int, session_uid: str) -> None:
        """Eager-create the ``MeetingSession`` keyed by ``session_uid`` (== the bot's
        ``connectionId``), so a recording upload resolves its meeting before the bot reports
        ``active`` (parent ``meetings.py`` MeetingSession insert). N sessions accumulate per
        meeting (one per bot connection / continued run)."""
        ...

    async def list_sessions(self, *, meeting_id: int) -> list:
        """All ``session_uid``s for a meeting, oldest-first — the sessions the response lists."""
        ...

    async def set_bot_container(self, *, meeting_id: int, bot_container_id: str) -> dict:
        """Record the kernel-assigned workload id/name on the meeting and return the updated row."""
        ...

    async def fail_meeting(
        self,
        *,
        meeting_id: int,
        reason: str,
        failure_stage: Optional[str] = "requested",
        completion_reason: str = "start_failed",
        data: Optional[dict] = None,
        outcome: Any = None,
        workload_id: Optional[str] = None,
        workload_gone: bool = True,
    ) -> Optional[dict]:
        """Mark a meeting ``failed`` BY ID (no session_uid), stamping ``reason``/``failure_stage`` into
        ``meeting.data`` — the spawn-time failure path (#718). A workload dead on arrival is refused
        BEFORE the ``MeetingSession`` exists, so the session-keyed ``update_meeting_status`` cannot
        reach the row; this fails it directly so no ``requested`` row lingers for the reaper to flip
        reason-less. Returns the updated row (or ``None`` for an unknown id).

        ``completion_reason`` defaults to the spawn path's ``start_failed``. The USER-STOP terminals
        pass ``stopped`` — and whatever the caller passes, ``stop_requested`` on the row (or in
        ``data``) DOMINATES it (``lifecycle.machine.dominant_completion_reason``), so this writer
        cannot record a fault over a stop either.

        ``failure_stage=None`` writes NO stage: a PLANNED row that is cancelled before any bot
        existed has no stage to attribute, and inventing one ("requested") would claim a spawn that
        never happened. ``data`` merges extra keys (the stop path's ``stop_requested``).

        ``outcome`` (an ``intake.status.Outcome``) is the ``not_sent`` outcome the spawn failure
        ends the meeting with; a meeting that already has an outcome keeps it. A row that already
        finished is left as it is: its terminal is written once.

        §6.9 F-K2: on a meeting entries manage that is still on, the failure is retried instead
        (``intake.retry``): the row goes back to ``requested`` with ``bot.retry``, recording this
        attempt's workload ``workload_id`` (``None``: it started none) and whether it is gone
        (``workload_gone``: the runtime refused it; a timed-out create is not proof). A row
        waiting for its next bot is left as it is. The last failure of a meeting that already had
        a bot session drops the ``not_sent`` outcome on a meeting entries manage: a bot was
        sent."""
        ...

    async def get_meeting(self, meeting_id: int) -> Optional[dict]:
        """Read ONE meeting row by id — the spawn fence's fresh read of ``data.stop_requested``
        (and the stop route's fresh read of ``bot_container_id``). Deliberately not served from any
        snapshot the caller already holds: both readers exist precisely because the row may have
        changed under them."""
        ...

    async def count_active_bots(self, *, user_id: int, exclude_meeting_id: Optional[int] = None) -> int:
        """Count the user's ACTIVE (non-terminal) bots for the max-bots quota (P3e).

        EXCLUDES infra ``browser_session`` workloads (parent ``meetings.py:1091``
        ``Meeting.platform != "browser_session"``). The active set is
        ``{requested, joining, awaiting_admission, active}``. ``exclude_meeting_id`` lets a
        ``continue_meeting`` reopen not double-count the row it is about to reuse."""
        ...

    async def list_service_authority_sessions(self) -> list[dict]:
        """Active admitted rows carrying a frozen service-authority identity."""
        ...

    async def record_service_authority_decision(
        self,
        *,
        meeting_id: int,
        request: Any,
        decision: Any,
    ) -> bool:
        """Append the next monotonic boundary decision; return whether it was new."""
        ...

    async def list_service_authority_teardowns(self) -> list[dict]:
        """Denied stop intents whose runtime teardown is not yet confirmed."""
        ...

    async def claim_service_authority_teardown(
        self,
        *,
        meeting_id: int,
        claim_id: str,
        claimed_at: Any,
        lease_seconds: float,
    ) -> Optional[dict]:
        """Lease one pending teardown under storage serialization."""
        ...

    async def confirm_service_authority_teardown(
        self,
        *,
        meeting_id: int,
        decision_id: str,
        claim_id: str,
    ) -> bool:
        """Mark one matching stop intent confirmed; replay returns false."""
        ...

    async def get_status_by_session(self, *, session_uid: str) -> Optional[str]:
        """Resolve ``session_uid`` (== the bot's ``connectionId``) → the meeting's CURRENT persisted
        status string, or ``None`` for an unknown session. Used to REHYDRATE the in-memory lifecycle
        FSM after a meeting-api restart (LIFECYCLE-409): the in-memory store is non-durable, so the
        callback reconciles a fresh/empty record against the DB's real status BEFORE applying the
        bot's event (else a terminal event on an empty store creates a status=None record and 409s)."""
        ...

    async def get_lifecycle_state_by_session(self, *, session_uid: str) -> Optional[dict]:
        """Return the persisted lifecycle state needed to restore the FSM after restart.

        Shape: ``{"status": str, "data": dict}``. The transition trail is part of the durable
        lifecycle fact: restoring only the current status would erase the producer-observed
        admission time when the terminal callback arrives after a process restart.
        """
        ...

    async def update_meeting_status(
        self,
        *,
        session_uid: str,
        status: str,
        completion_reason: Optional[str] = None,
        failure_stage: Optional[str] = None,
        data: Optional[dict] = None,
        change_reason: Optional[str] = None,
        expected_from: Optional[Any] = None,
        transition_source: Optional[str] = None,
    ) -> Optional[dict]:
        """Persist a bot ``lifecycle.v1`` advance to the DB meeting row + RETURN the updated row dict
        (incl. ``data`` — so the lifecycle callback can deliver the per-user webhook from
        ``meeting.data`` without a second read), or ``None`` for an unknown session. Set
        ``status`` and merge ``completion_reason`` / ``failure_stage`` + the receiver's forensics into
        ``meeting.data`` JSONB. Maps ``session_uid`` (== the bot's ``connectionId``) → meeting via
        ``meeting_sessions``; a no-op for an unknown session (e.g. a self-host bot). So the live FSM is
        DURABLE + QUERYABLE (``GET /meetings`` reflects it, survives a restart) — not only the
        in-process ``MeetingStore``. A status change is recorded through the status writer (§1.4),
        its event's ``change.reason`` being ``change_reason``. The status changes only from one of
        ``expected_from`` (default: the live statuses), and a finished meeting never changes
        status again: such a write changes nothing and returns ``None``.

        §6.9 F-K2: a session's terminal that is a bot failure while the meeting is on sends the
        meeting back to ``requested`` with ``bot.retry`` (``intake.retry``) and returns that row.
        ``transition_source`` is what drove the edge (``lifecycle.machine.TransitionSource``): a
        ``completed`` the runtime drove (``runtime_destroy``) is a lost bot, and its workload is
        proven gone. A lost bot on the meeting's last attempt ends it ``failed``. A meeting
        waiting for its next bot takes no status write (data-only writes still land), and a
        session that isn't the meeting's newest writes nothing at all (``None``)."""
        ...


@runtime_checkable
class RuntimeClient(Protocol):
    """The runtime.v1 spawn hop. ``create_workload`` POSTs a ``WorkloadSpec`` to the kernel's
    ``POST /workloads`` and returns ``{"workloadId": ..., "state": ...}`` (the parent's
    ``_spawn_via_runtime_api`` over ``POST /containers``). Raises ``QuotaExceeded`` on 429."""

    async def create_workload(self, spec: dict) -> dict:
        ...

    async def delete_workload(self, workload_id: str) -> None:
        """Tear down a previously-spawned workload (``DELETE /workloads/{id}`` on the kernel).

        The COMPENSATION for a partial spawn (ROB3) and the reconcile sweeps' orphan-kill. A clean
        return means the kernel CONFIRMED the teardown (workload destroyed). Raises
        ``WorkloadUnknown`` on a 404 — the kernel does not know the workload, so termination is
        UNCONFIRMED: a container may still be live (a recreated runtime that lost its registry).
        Callers must treat that as failure-to-confirm and fail loud, never as "already gone"."""
        ...

    async def get_workload(self, workload_id: str) -> Optional[dict]:
        """The bot LIVENESS probe (``GET /workloads/{id}`` on the kernel). Returns the workload status
        ``{"workloadId": ..., "state": ...}`` while the kernel still tracks it, or ``None`` when the
        workload is GONE (404 — destroyed and reaped from the store). The reconcile sweep keys the
        active-reap on this, NOT on transcript-segment staleness: a quiet-but-live bot keeps a
        ``running`` workload, so it is never reaped on silence alone."""
        ...


class QuotaExceeded(Exception):
    """The runtime kernel rejected the spawn for owner quota (429) — surfaced as HTTP 429.

    The defense-in-depth BACKSTOP for the per-user concurrency cap: meeting-api pre-checks the cap
    (``MaxBotsExceeded``), and the kernel re-checks it via its ``owner_quota`` (this)."""


class MaxBotsExceeded(Exception):
    """meeting-api's OWN per-user concurrency pre-check rejected the spawn (P3e) — HTTP 429.

    Raised BEFORE the runtime call when the user already has ``max_concurrent`` ACTIVE bots
    (excluding infra ``browser_session``). Distinct from ``QuotaExceeded`` (the kernel's backstop),
    but both map to 429 at the route."""

    def __init__(self, user_id: int, cap: int, active: Optional[int] = None):
        self.user_id = user_id
        self.cap = cap
        # The user's active-bot count the check saw; ``None`` when the cap was refused unread
        # (a depleted cap ``<= 0``).
        self.active = active
        super().__init__(f"User has reached the maximum concurrent bot limit ({cap}).")


class AuthSessionNotConfigured(Exception):
    """``BOT_AUTHENTICATED=true`` without a complete userdata store config — HTTP 503.

    Authenticated mode is a deployment property: the knob demands ``BOT_USERDATA_S3_PATH`` +
    ``BOT_S3_ENDPOINT`` + ``BOT_S3_BUCKET`` (scoped credentials via ``BOT_S3_ACCESS_KEY`` /
    ``BOT_S3_SECRET_KEY``). A spawn is refused loud BEFORE any DB write — never a bot that
    silently joins anonymous when the operator configured signed-in."""


class AuthSessionBusy(Exception):
    """A second concurrent authenticated spawn against the SAME stored session — HTTP 409.

    Names the conflicting meeting so the operator can wait for or stop it. One identity,
    one writer: serializing spawns per ``userdata_s3_path`` protects both the account's
    risk posture (one cookie jar live from one place) and write-back integrity."""

    def __init__(self, conflicting_meeting_id: int, userdata_s3_path: str):
        self.conflicting_meeting_id = conflicting_meeting_id
        self.userdata_s3_path = userdata_s3_path
        super().__init__(
            f"authenticated session '{userdata_s3_path}' is in use by active meeting "
            f"{conflicting_meeting_id} — one stored session runs one bot at a time"
        )


class SpawnFailed(Exception):
    """The runtime kernel could not start the workload (non-201, non-429) — meeting → failed.

    ALSO raised (ROB3) when a post-spawn DB write fails AFTER the workload was created: the orphaned
    workload is torn down (``RuntimeClient.delete_workload``) and the spawn is re-raised as this, so
    the route maps it to 502 and no inconsistent half-spawned state is left behind.

    ``refused`` says whether the runtime explicitly refused the workload (a 4xx, or a body that
    reports it dead), so none was started. A 5xx is not a refusal: the workload may exist
    (§6.9 F-K2 proves it gone before another bot goes)."""

    def __init__(self, *args: object, refused: bool = True) -> None:
        super().__init__(*args)
        self.refused = refused


class WorkloadUnknown(Exception):
    """The runtime answered 404 for a workload id — it does NOT know the workload.

    NOT evidence the container is gone: a runtime whose registry was lost (recreate) 404s over a
    STILL-RUNNING bot (the orphaned-live-bot incident). A delete/stop that gets this must report
    termination as UNCONFIRMED (fail loud), and the lifecycle FSM must never advance a meeting to
    a terminal state on it — only positive evidence (a tracked terminal workload state, or the
    bot's own lifecycle callback) advances the FSM."""

    def __init__(self, workload_id: str):
        self.workload_id = workload_id
        super().__init__(f"runtime does not know workload {workload_id!r} (termination unconfirmed)")


class TranscriptionNotConfigured(Exception):
    """transcribe_enabled=true but no transcription backend resolved (Settings nor env)."""


class BrowserBotDisabled(Exception):
    """§8d — this deployment captures this platform another way, so a browser bot is refused.

    Raised instead of spawning, because the alternative is silent: a Zoom pod with no RTMS session
    finds no settings, falls through to the browser path and joins the call, while the RTMS stream
    Zoom opened times out unused. Nothing logs an error, because nothing considers it one.
    """



#: ``meetings.data`` key: the workloads whose delete wasn't confirmed when the meeting ended or
#: freed its link, each ``{workload, since}``, whatever the meeting's status now. The reconcile
#: sweep retries each (§6.9 F-K2, F-I).
UNPROVEN_TEARDOWN = "unproven_teardown"


def pending_teardowns(data: Any) -> list[dict]:
    """The workloads ``data`` holds pending their delete (``UNPROVEN_TEARDOWN``)."""
    raw = data.get(UNPROVEN_TEARDOWN) if isinstance(data, dict) else None
    return [t for t in raw if isinstance(t, dict)] if isinstance(raw, list) else []


def unproven_teardown(data: Any, workload: str, *, now: Optional[datetime] = None) -> dict:
    """The one ``meetings.data`` patch every path writes when it ends a meeting, or frees its
    link, while ``workload`` may still run: ``data``'s pending list with ``{workload, since}``
    added (a workload already on it keeps its ``since``; nothing on it is dropped). The reconcile
    sweep deletes each, bounded (``reconcile.retry_unproven_teardowns``, §6.9 F-K2, F-I)."""
    pending = pending_teardowns(data)
    if any(t.get("workload") == workload for t in pending):
        return {UNPROVEN_TEARDOWN: pending}
    at = now or datetime.now(timezone.utc)
    return {UNPROVEN_TEARDOWN: [*pending, {"workload": workload, "since": at.isoformat()}]}


def teardown_done(data: Any, workload: Optional[str]) -> dict:
    """The patch that takes ``workload`` off ``data``'s pending list (the key goes with the last
    one)."""
    rest = [t for t in pending_teardowns(data) if t.get("workload") != workload]
    return {UNPROVEN_TEARDOWN: rest or None}


#: ``meetings.data`` key: the meeting end whose meeting-level finish has been taken, ``{status,
#: session}`` (the finished status and the newest session), written with the claim so each end
#: is finished at most once (§6.9 F-FIN, ``MeetingRepo.claim_finish``).
FINISHED_END = "finished_end"


def finished_end(status: str, session_uid: str) -> dict:
    """The ``FINISHED_END`` value of the end a finished meeting's newest session names."""
    return {"status": status, "session": session_uid}


#: ``meetings.data`` key: the session a spawn will write, and when it claimed, inserted or reopened
#: the row: ``{session, at}``. Written in that same transaction, before the workload create.
SPAWN_SESSION = "spawn_session"


def spawn_session(session_uid: str, *, now: Optional[datetime] = None) -> dict:
    """The ``meetings.data`` patch a spawn writes with its claim, insert or reopen, before it
    creates the workload. ``workload_id_for(meeting_id, session)`` names that workload, so a spawn
    that dies between the create and its session write leaves a row that names it
    (``intake.retry.unfinished_spawn``, §6.9 F-K2)."""
    at = now or datetime.now(timezone.utc)
    return {SPAWN_SESSION: {"session": session_uid, "at": at.isoformat()}}


def workload_id_for(meeting_id: Any, session_uid: str) -> str:
    """The workload id a spawn asks the runtime for: the meeting and the session's first eight
    characters (``request_bot``). A session with no recorded workload is known by it (§6.9 F-K2)."""
    return f"mtg-{meeting_id}-{session_uid[:8]}"


# ── shared row-shaping helpers (here, not in adapters, so the in-memory fakes reuse the
#    EXACT same code without importing the SQLAlchemy adapters module) ─────────────────

def _stopped_reopen_detail(meeting_id) -> str:
    """The 409 a ``continue_meeting`` against a USER-STOPPED row answers with.

    Outward-facing, so it names the working path and nothing else: a stopped meeting is finished,
    and a new run is a new ``POST /bots``."""
    return (
        f"meeting {meeting_id} was stopped by the user and cannot be continued — "
        f"POST /bots again (without continue_meeting) to start a new bot"
    )


# The terminal attribution ``reopen_meeting`` used to DELETE. A continued run is a second run on one
# row, so the first run's ending is history, not noise: erasing it left no record that the row had
# ever completed, which is how a resurrected row (rev 193, 26313) read as if it had never ended.
_COMPLETION_HISTORY_KEY = "completion_history"
_ARCHIVED_KEYS = ("completion_reason", "failure_stage", "failure_reason", "join_evidence")
_COMPLETION_HISTORY_CAP = 20


def _archive_completion(data: dict) -> dict:
    """Move a row's terminal attribution into ``data.completion_history`` instead of erasing it.

    Called by both ``reopen_meeting`` implementations (SQL + fake) so the two cannot drift. Capped
    like every other ring-buffer this codebase persists into ``meeting.data``; a row reopened
    hundreds of times must not grow its JSONB without bound."""
    archived = {key: data.pop(key) for key in _ARCHIVED_KEYS if data.get(key) is not None}
    if not archived:
        return data
    archived["reopened_at"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    history = data.get(_COMPLETION_HISTORY_KEY)
    history = list(history) if isinstance(history, list) else []
    history.append(archived)
    data[_COMPLETION_HISTORY_KEY] = history[-_COMPLETION_HISTORY_CAP:]
    return data

class MeetingStopped(Exception):
    """The user's STOP applies to this meeting, so no bot may be started on it → HTTP 409.

    Two spawn paths raise it, both from the same rule (founder ruling 2026-08-17, *"explicit stop
    must be stop, evict"*):

      * **the spawn fence** — a DELETE landed while this very spawn was in flight. Stage rev 193
        (row 26313): DELETE 0.4s after POST answered 200 and flagged the row, then the workload was
        created and the bot joined, because the stop's direct teardown targeted a workload that did
        not exist yet and the leave command was published before the bot could subscribe.
      * **``continue_meeting``** — reopening a row the user STOPPED would resurrect exactly the run
        they ended (rev 193 resurrected 26313 to ``requested`` with ``stop_requested`` still true).

    A stopped meeting is not a broken one: a fresh ``POST /bots`` (without ``continue_meeting``)
    starts a new run on a new row, and that is the documented path. The detail string says so."""


class ClaimNotDue(Exception):
    """The ``scheduled`` row named by ``claim_meeting_id`` is no longer due by the scheduler's
    window (``claim_due``): its time changed between the scheduler's read and the claim. Nothing
    was written; the next tick decides the row again."""

    def __init__(self, meeting_id: int):
        self.meeting_id = meeting_id
        super().__init__(f"meeting {meeting_id} is no longer due")


class ClaimTargetMoved(Exception):
    """The row named by ``claim_meeting_id`` is no longer on the link the spawn was built for: its
    link changed between the caller's read and the claim. Nothing was written; the caller re-reads
    the row and spawns again."""

    def __init__(self, meeting_id: int):
        self.meeting_id = meeting_id
        super().__init__(f"meeting {meeting_id} is no longer on the link this spawn was built for")


@dataclass(frozen=True)
class PlannedRow:
    """A planned (``idle``/``scheduled``) row as upstream ``POST /bots`` compares it (§1.5):
    ``start`` is the meeting time (``data.scheduled_at``, else ``start_time``, else
    ``created_at``), ``end`` its ``meeting_aw_state.scheduled_end_at`` (``None``: open-ended),
    ``created`` its ``created_at``, and ``managed`` whether entries manage it (it has at least one
    ``meeting_entries`` row)."""

    id: int
    status: str
    start: Optional[datetime]
    end: Optional[datetime]
    created: Optional[datetime]
    managed: bool

    @classmethod
    def of(cls, meeting_id: int, status: str, data: Any, start_time: Any, created_at: Any,
           scheduled_end_at: Any, managed: bool) -> "PlannedRow":
        from ..intake.rules import as_utc, meeting_start

        return cls(meeting_id, status, meeting_start(data, start_time, created_at),
                   as_utc(scheduled_end_at), as_utc(created_at), bool(managed))


def planned_claim(rows: list[PlannedRow], *, now: datetime) -> Optional[int]:
    """The planned row upstream ``POST /bots`` claims (§1.5); ``None`` means insert.

      1. Among entry-managed rows, the R1 ``join_now`` rule (``intake.rules.join_now_target`` with
         ``JOIN_NOW_ADOPT_AHEAD_S``): the earliest one not yet ended starting within the window.
      2. Else among entry-less rows, upstream's own rule: the newest, leaving out any that starts
         after ``now + JOIN_NOW_ADOPT_AHEAD_S``, so a future occurrence is never claimed.

    Both the SQL adapter and the in-memory fake call it, so the two cannot drift."""
    from datetime import timedelta

    from ..intake.rules import join_now_target
    from ..intake.settings import join_now_adopt_ahead_s

    ahead = join_now_adopt_ahead_s()
    target = join_now_target(
        [r for r in rows if r.managed], now=now, adopt_ahead_s=ahead
    )
    if target is not None:
        return target.id
    horizon = now + timedelta(seconds=ahead)
    upstream = [r for r in rows if not r.managed and (r.start is None or r.start <= horizon)]
    if not upstream:
        return None
    oldest = datetime.min.replace(tzinfo=timezone.utc)
    return max(upstream, key=lambda r: (r.created or oldest, r.id)).id


class DuplicateMeeting(Exception):
    """The user already has an active/requested meeting for (platform, native_id) → HTTP 409.

    Raised by ``MeetingRepo.create_meeting_guarded`` (the atomic dedup) — either because the in-txn
    dedup query found an active row, or because the unique partial index on active rows rejected the
    concurrent insert (the DB-level backstop). Re-exported from ``service`` for the router's mapping."""


# Statuses in which the bot has NOT yet reached the meeting. Their row goes quiet by DESIGN — a bot
# parked in a waiting room reports `awaiting_admission` once and then polls silently for the whole
# lobby budget the control plane handed it — so they carry their OWN (longer) reconcile window.
# `needs_help` is one of them: it is entered from `joining` or `awaiting_admission` only, and
# `active -> needs_help` is not an edge (lifecycle.machine.LEGAL_TRANSITIONS).
PRE_ACTIVE_MEETING_STATUSES = frozenset({"requested", "joining", "awaiting_admission", "needs_help"})


def reconcile_grace_for_status(
    status: Optional[str],
    stop_grace: float,
    active_grace: float,
    preactive_grace: Optional[float] = None,
) -> float:
    """The reconcile window a stale row is measured against — the ONE definition both the SQL adapter
    and the in-memory fake read, so the two listings can never drift.

      * ``stopping``   → ``stop_grace``      (a stop was requested: clear it fast)
      * PRE-ACTIVE     → ``preactive_grace`` (must OUTLAST the lobby budget we issued — #862)
      * everything else→ ``active_grace``    (a bot-present row: a longer idle before we look)

    ``requested`` is ``active_grace``: a bot's first act is ``joining``, so no lobby budget runs
    yet. The sweep holds a ``requested`` row whose workload is alive (a Pending pod) until
    ``preactive_grace`` (``lifecycle.reconcile.reconcile_stale_nonterminal_sweep``).
    """
    if status == "stopping":
        return stop_grace
    if status in PRE_ACTIVE_MEETING_STATUSES and status != "requested":
        return active_grace if preactive_grace is None else preactive_grace
    return active_grace
