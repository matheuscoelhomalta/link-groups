// Each invocation holds the same OS lock through the read and atomic replacement.
// SSH only transports requests; no listening server or background service is needed.
export const SYNC_SERVER = String.raw`
import fcntl, json, os, shutil, sys, tempfile, uuid
from pathlib import Path

# The client shows stderr to the user, so report the message without a traceback.
sys.excepthook = lambda kind, error, trace: print(error, file=sys.stderr)

root = Path.home() / "Library/Application Support/Link Groups Sync"
root.mkdir(parents=True, exist_ok=True, mode=0o700)
database = root / "database.json"
request = json.load(sys.stdin)

def validate(db):
    if not isinstance(db, dict) or db.get("version") != 1 or not isinstance(db.get("groups"), list):
        raise ValueError("Invalid group database")
    group_ids = set()
    for group in db["groups"]:
        if not isinstance(group, dict) or not isinstance(group.get("links"), list):
            raise ValueError("Invalid group")
        for field in ("id", "title"):
            if not isinstance(group.get(field), str) or not group[field].strip():
                raise ValueError("Invalid group field")
        if group["id"] in group_ids:
            raise ValueError("Duplicate group ID")
        group_ids.add(group["id"])
        link_ids = set()
        for link in group["links"]:
            if not isinstance(link, dict):
                raise ValueError("Invalid link")
            for field in ("id", "title", "url"):
                if not isinstance(link.get(field), str) or not link[field].strip():
                    raise ValueError("Invalid link field")
            if link["id"] in link_ids:
                raise ValueError("Duplicate link ID")
            link_ids.add(link["id"])

def save(state):
    if database.exists():
        previous = json.loads(database.read_text())
        backups = root / "backups"
        backups.mkdir(exist_ok=True, mode=0o700)
        snapshot = backups / ("revision-%s.json" % previous["revision"])
        if not snapshot.exists():
            with snapshot.open("x") as output:
                os.chmod(snapshot, 0o600)
                json.dump(previous["db"], output)
                output.flush()
                os.fsync(output.fileno())
        shutil.copyfile(database, root / "database-backup.json")
        os.chmod(root / "database-backup.json", 0o600)
    with tempfile.NamedTemporaryFile(mode="w", dir=root, delete=False) as output:
        temporary = output.name
        json.dump(state, output)
        output.flush()
        os.fsync(output.fileno())
    os.replace(temporary, database)

def received(state, receipt):
    return state is not None and receipt is not None and receipt["id"] in (
        state.get("reconciliations", {}).get(receipt["clientId"], [])
    )

def visible_state(state, receipt):
    response = {key: value for key, value in state.items() if key != "reconciliations"}
    if received(state, receipt):
        response["receiptId"] = receipt["id"]
    return response

with (root / "database.lock").open("a") as lock:
    os.chmod(root / "database.lock", 0o600)
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        state = json.loads(database.read_text()) if database.exists() else None
        if state is not None:
            if state.get("version") != 1 or not isinstance(state.get("revision"), int):
                raise ValueError("Invalid sync database")
            if "databaseId" in state and (not isinstance(state["databaseId"], str) or not state["databaseId"]):
                raise ValueError("Invalid sync database identity")
            receipts = state.get("reconciliations", {})
            if not isinstance(receipts, dict) or any(
                not isinstance(key, str) or not key or not isinstance(value, list) or any(
                    not isinstance(identifier, str) or not identifier for identifier in value
                )
                for key, value in receipts.items()
            ):
                raise ValueError("Invalid reconciliation receipts")
            validate(state["db"])
    except (ValueError, AttributeError, KeyError) as error:
        raise ValueError("The shared database is damaged (%s). Restore it from a backup on the sync Mac." % error) from None
    action = request["action"]
    if action == "write" and request.get("databaseId") is not None and (
        state is None or request["databaseId"] != state.get("databaseId")
    ):
        raise ValueError("The shared database identity changed")
    reconciliation = request.get("reconciliation")
    check_receipt = request.get("checkReceipt")
    for receipt in (reconciliation, check_receipt):
        if receipt is not None and (not isinstance(receipt, dict) or any(
            not isinstance(receipt.get(field), str) or not receipt[field]
            for field in ("clientId", "id")
        )):
            raise ValueError("Invalid reconciliation identifier")
    if received(state, reconciliation):
        print(json.dumps(visible_state(state, None)))
        sys.exit(0)
    changed = False
    if action == "join":
        incoming = request["db"]
        validate(incoming)
        if state is None:
            state = {"version": 1, "revision": 0, "db": incoming}
            changed = True
        else:
            before = json.dumps(state["db"], sort_keys=True)
            groups = {group["id"]: group for group in state["db"]["groups"]}
            for group in incoming["groups"]:
                existing = groups.get(group["id"])
                if existing is None:
                    state["db"]["groups"].append(group)
                    groups[group["id"]] = group
                else:
                    links = {link["id"] for link in existing["links"]}
                    existing["links"].extend(link for link in group["links"] if link["id"] not in links)
            if json.dumps(state["db"], sort_keys=True) != before:
                state["revision"] += 1
                changed = True
    elif action == "write":
        if state is None:
            raise ValueError("Sync database has not been initialized")
        validate(request["db"])
        if request["revision"] != state["revision"]:
            print(json.dumps({"conflict": True}))
            sys.exit(0)
        changed = request["db"] != state["db"]
        if changed:
            state["db"] = request["db"]
            state["revision"] += 1
    elif action != "read":
        raise ValueError("Unknown sync action")
    if state is None:
        raise ValueError("Sync database has not been initialized")
    if "databaseId" not in state:
        state["databaseId"] = str(uuid.uuid4())
        changed = True
    if reconciliation is not None and action in ("join", "write"):
        state.setdefault("reconciliations", {}).setdefault(reconciliation["clientId"], []).append(reconciliation["id"])
        changed = True
    if changed:
        save(state)
    print(json.dumps(visible_state(state, check_receipt)))
`;
