#!/usr/bin/env bash
set +x
set -Eeuo pipefail
umask 077

usage() {
    cat <<'HELP'
Usage: bash import-codex-config.sh [options]
  --source DIR      Host Codex home (default: $CODEX_HOME or $HOME/.codex)
  --project NAME    Compose project (default: $COMPOSE_PROJECT or infinite-canvas)
  --container NAME  Use a specific running application container
  --magpie-gateway  Configure the host Magpie user service and a private container key
  --sync-magpie-gateway  Refresh gateway allowlist and sync host model_catalog_json
  --sync-model-catalog   Sync host model_catalog_json into the container when changed
  --install-catalog-watcher  Enable a systemd --user path watcher for model_catalog_json
  --restart         Restart the application after importing (interrupts active work)
  --help            Show this help

Copies config.toml, optional auth.json and the referenced model_catalog_json file.
Backs up overwritten container files and validates with the container Codex CLI.
Host files, container sessions and skills are not moved or deleted.
Run as the host user whose Codex configuration should be imported.
--magpie-gateway restarts Magpie, preserves loopback access, and allows only the
selected container IPv4 address remotely. Requires Linux, Python 3, flock and an active
current-user magpie.service. CI/CD calls --sync-magpie-gateway after recreating app.
Sync skips providers other than infinite_canvas_magpie and requires the original
Magpie service owner and managed key state; it never creates a replacement key.
When a readable host model_catalog_json exists, --magpie-gateway and
--sync-magpie-gateway also sync it into the container and enable the user path watcher.
HELP
}

source_home="${CODEX_HOME:-$HOME/.codex}"
project="${COMPOSE_PROJECT:-infinite-canvas}"
project_explicit=false
container=""
restart=false
magpie=false
sync_magpie=false
sync_catalog=false
install_watcher=false
while (($#)); do
    case "$1" in
        --source|--project|--container)
            (($# >= 2)) && [[ -n "$2" ]] || { usage >&2; exit 2; }
            case "$1" in
                --source) source_home="$2" ;;
                --project) project="$2"; project_explicit=true ;;
                --container) container="$2" ;;
            esac
            shift 2 ;;
        --restart) restart=true; shift ;;
        --magpie-gateway) magpie=true; shift ;;
        --sync-magpie-gateway) sync_magpie=true; shift ;;
        --sync-model-catalog) sync_catalog=true; shift ;;
        --install-catalog-watcher) install_watcher=true; shift ;;
        --help|-h) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done

if "$sync_magpie" && { "$magpie" || "$sync_catalog" || "$restart"; }; then
    echo '--sync-magpie-gateway cannot be combined with --magpie-gateway, --sync-model-catalog or --restart.' >&2
    exit 2
fi
if "$sync_catalog" && "$magpie"; then
    echo '--sync-model-catalog cannot be combined with --magpie-gateway.' >&2
    exit 2
fi
files=(config.toml)
if ! "$sync_magpie" && ! "$sync_catalog"; then
    [[ -f "$source_home/config.toml" && -r "$source_home/config.toml" ]] || {
        echo "Cannot read $source_home/config.toml; use --source to select the host Codex home." >&2
        exit 1
    }
    if ! "$magpie" && [[ -e "$source_home/auth.json" || -L "$source_home/auth.json" ]]; then
        [[ -f "$source_home/auth.json" && -r "$source_home/auth.json" ]] || { echo 'Cannot read host auth.json.' >&2; exit 1; }
        files+=(auth.json)
    fi
fi
if [[ -z "$container" ]]; then
    ids="$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=app)"
    [[ -n "$ids" ]] || { echo "No running app container for project $project; use --project or --container." >&2; exit 1; }
    mapfile -t containers <<< "$ids"
    ((${#containers[@]} == 1)) || { echo 'Multiple app containers found; select one with --container.' >&2; exit 1; }
    container="${containers[0]}"
fi
container="$(docker inspect --format '{{if .State.Running}}{{.Id}}{{end}}' "$container")"
[[ -n "$container" ]] || { echo 'Container is not running.' >&2; exit 1; }

stage=""
magpie_backup=""
magpie_complete=false
cleanup() {
    local status=$?
    trap - EXIT INT TERM
    if [[ -n "$magpie_backup" ]] && ! "$magpie_complete"; then
        magpie_gateway rollback || echo "Magpie rollback failed; keep the private backup: $magpie_backup" >&2
    fi
    if [[ -n "$stage" ]]; then
        docker exec "$container" sh -eu -c '
            home="$(realpath "${CODEX_HOME:-$HOME/.codex}")"
            stage="$(realpath "$1")"
            test "${stage%/*}" = "$home"
            case "${stage##*/}" in .config-import.*) rm -rf -- "$stage" ;; *) exit 1 ;; esac
        ' sh "$stage" >/dev/null 2>&1 || true
    fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

magpie_gateway() {
    python3 - "$1" "$container" "$stage" "$magpie_backup" <<'PY'
import ipaddress
import json
import os
from pathlib import Path
import secrets
import shlex
import shutil
import subprocess
import sys
import tempfile

action, container, stage, backup_arg = sys.argv[1:]
marker = "# Managed by infinite-canvas Codex import.\n"
unit = "magpie.service"
state_dir = Path(os.environ.get("XDG_STATE_HOME", str(Path.home() / ".local/state"))) / "infinite-canvas"
state_file = state_dir / "magpie-gateway.json"
drop_dir = Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config"))) / "systemd/user/magpie.service.d"
drop_file = drop_dir / "zz-infinite-canvas-gateway.conf"

class SetupError(Exception):
    pass

def require(ok, message):
    if not ok:
        raise SetupError(message)

def run(args, *, data=None, env=None, check=True):
    if args[0] == "magpie":
        args = [magpie_executable, *args[1:]]
    result = subprocess.run(args, input=data, text=True, capture_output=True, env=env)
    require(not check or result.returncode == 0, "Command failed: " + " ".join(args[:3]) + "; command output suppressed to protect credentials.")
    return result.stdout.strip()

def show(prop):
    return run(["systemctl", "--user", "show", unit, "--property=" + prop, "--value"])

def private_dir(path):
    require(not path.is_symlink(), "Refusing a symlink directory: " + str(path))
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(path.is_dir() and path.stat().st_uid == os.getuid(), "Directory must belong to the current user: " + str(path))
    path.chmod(0o700)

def regular(path):
    require(not path.is_symlink() and (not path.exists() or (path.is_file() and path.stat().st_uid == os.getuid())), "Refusing a symlink, foreign-owned or non-file target: " + str(path))

def write(path, text):
    regular(path)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            os.chmod(temp, 0o600)
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)

def snapshot(path):
    regular(path)
    return path.read_text() if path.exists() else None

def restore(path, text):
    if text is None:
        regular(path)
        path.unlink(missing_ok=True)
    else:
        write(path, text)

def network():
    networks = json.loads(run(["docker", "inspect", "--format", "{{json .NetworkSettings.Networks}}", container]))
    require(len(networks) == 1, "Magpie setup requires exactly one application bridge network; refusing to guess a route.")
    name, addresses = next(iter(networks.items()))
    require(run(["docker", "network", "inspect", "--format", "{{.Driver}}", name]) == "bridge", "Magpie setup supports a Docker bridge network only.")
    client, gateway = (ipaddress.IPv4Address(addresses[k]) for k in ("IPAddress", "Gateway"))
    require(all(not (a.is_loopback or a.is_unspecified or a.is_multicast) for a in (client, gateway)), "Invalid Docker bridge IPv4 addresses.")
    return {"network": name, "client": str(client), "gateway": str(gateway)}

def process_env():
    pid = int(show("MainPID"))
    require(pid > 0 and show("ActiveState") == "active", "An active current-user magpie.service is required. Stop any manually started Magpie, run `magpie daemon install`, then retry; do not use sudo.")
    require(Path("/proc", str(pid)).stat().st_uid == os.getuid(), "Magpie service must run as the current user.")
    require(Path(os.readlink(f"/proc/{pid}/exe")).resolve() == Path(magpie_executable).resolve(), "The running service and the magpie command must use the same executable; restart the service after updating Magpie.")
    entries = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
    return dict(e.decode().split("=", 1) for e in entries if b"=" in e)

def key_rows():
    rows = run(["magpie", "gateway-key", "list"]).splitlines()
    return [line.split() for line in rows[1:] if len(line.split()) >= 3]

def verify_unit(addr, allowed):
    require(not show("EnvironmentFiles"), "EnvironmentFile overrides are not supported; refusing to widen the listener without a verified allowlist.")
    env = dict(value.split("=", 1) for value in shlex.split(show("Environment")) if "=" in value)
    require(env.get("MAGPIE_ADDR") == addr and env.get("MAGPIE_ALLOW_IPS") == allowed, "Another systemd override supersedes the managed listener or allowlist; no restart was performed.")

def configure(addr, allowed):
    require(network() == tx["network"], "The application IP changed during setup; retry with the current container.")
    write(drop_file, marker + '[Service]\nEnvironment="MAGPIE_ADDR=' + addr + '"\nEnvironment="MAGPIE_ALLOW_IPS=' + allowed + '"\n')
    run(["systemctl", "--user", "daemon-reload"])
    verify_unit(addr, allowed)
    # Magpie supplies its own startup/readiness wait. Do not add a separate retry policy.
    run(["magpie", "daemon", "restart"], env={**os.environ, "MAGPIE_ADDR": addr}, check=False)
    env = process_env()
    require(env.get("MAGPIE_ADDR") == addr and env.get("MAGPIE_ALLOW_IPS") == allowed, "The Magpie process did not adopt the managed listener and allowlist.")

def probe(expected, authenticated):
    code = '''const fs = require("node:fs");
const p = JSON.parse(fs.readFileSync(process.argv[1] + "/magpie-gateway.json", "utf8"));
try {
  const response = await fetch(p.base_url + "/models", { redirect: "manual", headers: process.argv[3] === "yes" ? { Authorization: "Bearer " + p.key } : {} });
  await response.body?.cancel();
  process.stdout.write(String(response.status));
} catch { process.stdout.write("unreachable"); }'''
    status = run(["docker", "exec", container, "bun", "-e", code, stage, str(expected), "yes" if authenticated else "no"])
    require(status == str(expected), f"Magpie container probe expected HTTP {expected}, got {status if status.isdigit() else 'unreachable'}. Check Magpie version, firewall and gateway authentication; rollback follows.")

def probe_excluded_client():
    # Use the already loaded app image on the same bridge with a separate IP,
    # no credentials or persistent mounts, to prove the /32 restriction works.
    image = run(["docker", "inspect", "--format", "{{.Image}}", container])
    code = '''try {
  const response = await fetch(process.argv[1], { redirect: "manual" });
  await response.body?.cancel();
  process.stdout.write(String(response.status));
} catch { process.stdout.write("unreachable"); }'''
    status = run(["docker", "run", "--rm", "--pull", "never", "--network", tx["network"]["network"], "--entrypoint", "bun", image,
                  "-e", code, "http://" + tx["network"]["gateway"] + ":3425/v1/models"])
    require(status == "403", "Magpie excluded-client probe must return HTTP 403; deployment stopped without changing the service.")

try:
    require(sys.platform == "linux" and os.getuid() != 0, "Run Magpie setup on Linux as its non-root host user, not with sudo.")
    magpie_executable = shutil.which("magpie") or os.environ.get("MAGPIE_EXECUTABLE")
    require(magpie_executable is not None and Path(magpie_executable).is_absolute() and Path(magpie_executable).is_file() and os.access(magpie_executable, os.X_OK), "Cannot find an executable Magpie CLI for this host user.")
    if action == "lock":
        private_dir(state_dir)
        lock_file = state_dir / "magpie-gateway.lock"
        regular(lock_file)
        fd = os.open(lock_file, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        os.close(fd)
        print(lock_file)
    elif action in ("begin", "begin-sync"):
        env = process_env()
        require(env.get("HOME") == os.environ.get("HOME") and env.get("XDG_CONFIG_HOME", str(Path.home() / ".config")) == os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config")), "The Magpie service uses another HOME/XDG_CONFIG_HOME; run with that user's configuration.")
        require(not env.get("MAGPIE_TLS_CERT") and not env.get("MAGPIE_TLS_KEY"), "Existing Magpie TLS configuration is not changed automatically.")
        require(not show("EnvironmentFiles"), "Magpie EnvironmentFile overrides are unsupported; no host changes were made.")
        private_dir(state_dir)
        private_dir(drop_dir)
        previous_drop = snapshot(drop_file)
        require(previous_drop is None or previous_drop.startswith(marker), "The target drop-in is not owned by this script; refusing to overwrite it.")
        previous_state = snapshot(state_file)
        identity = json.loads(previous_state) if previous_state is not None else None
        if action == "begin-sync":
            require(identity is not None and previous_drop is not None, "Initialize --magpie-gateway as the Magpie service owner first; CI sync requires that same user and managed key state.")
        if identity is not None:
            require(all(isinstance(identity.get(k), str) and identity[k] for k in ("id", "name", "key")), "Invalid managed Magpie key state; restore its private backup before retrying.")
            require(any(row[:3] == [identity["id"], identity["name"], "enabled"] for row in key_rows()), "The managed gateway key was revoked, renamed or disabled; refusing to recreate it silently.")
        backup = Path(tempfile.mkdtemp(prefix="magpie-backup-", dir=state_dir))
        tx = {"network": network(), "sync": action == "begin-sync", "previous_drop": previous_drop, "previous_state": previous_state, "identity": identity, "new_key": identity is None, "service_changed": False, "service_env": {k: env.get(k) for k in ("MAGPIE_ADDR", "MAGPIE_ALLOW_IPS")}}
        write(backup / "transaction.json", json.dumps(tx))
        print(backup)
    else:
        backup = Path(backup_arg)
        require(backup.resolve().parent == state_dir.resolve() and backup.name.startswith("magpie-backup-") and not backup.is_symlink(), "Invalid Magpie backup directory.")
        tx = json.loads((backup / "transaction.json").read_text())
        if action == "prepare":
            if tx["new_key"]:
                tx["identity"] = {"name": "infinite-canvas-" + secrets.token_hex(8)}
                write(backup / "transaction.json", json.dumps(tx))
                key = run(["magpie", "gateway-key", "add", tx["identity"]["name"]])
                require(key and key.isascii() and not any(c.isspace() for c in key), "Magpie did not return a valid gateway key; command output is suppressed.")
                matches = [row for row in key_rows() if row[1] == tx["identity"]["name"]]
                require(len(matches) == 1 and matches[0][2] == "enabled", "Cannot identify the newly created gateway key.")
                tx["identity"].update(id=matches[0][0], key=key)
                write(backup / "transaction.json", json.dumps(tx))
            payload = {"base_url": "http://" + tx["network"]["gateway"] + ":3425/v1", "key": tx["identity"]["key"]}
            run(["docker", "exec", "-i", container, "sh", "-eu", "-c", 'umask 077; cat > "$1/magpie-gateway.json"', "sh", stage], data=json.dumps(payload))
        elif action == "activate":
            require(network() == tx["network"], "The application IP changed during setup; retry with the current container.")
            desired_allow = tx["network"]["client"] + "/32"
            if tx["sync"] and tx["service_env"].get("MAGPIE_ADDR") == "0.0.0.0:3425" and tx["service_env"].get("MAGPIE_ALLOW_IPS") == desired_allow:
                # Validate the live process and effective unit, then exercise
                # denied and allowed clients without mutating the service.
                verify_unit("0.0.0.0:3425", desired_allow)
                env = process_env()
                require(all(env.get(k) == v for k, v in tx["service_env"].items()), "Magpie process environment changed during synchronization.")
                probe_excluded_client()
                probe(401, False)
                probe(200, True)
                print("Magpie checks passed without restart: excluded client 403, missing key 401, application key 200.")
            else:
                # Prove enforcement before exposing a changed listener.
                tx["service_changed"] = True
                write(backup / "transaction.json", json.dumps(tx))
                configure(tx["network"]["gateway"] + ":3425", "127.0.0.1")
                probe(403, True)
                configure(tx["network"]["gateway"] + ":3425", desired_allow)
                probe(401, False)
                probe(200, True)
                configure("0.0.0.0:3425", desired_allow)
                probe(401, False)
                probe(200, True)
                print("Magpie checks passed: excluded IP denied, missing key denied, application key accepted.")
        elif action == "commit":
            require(network() == tx["network"], "The application IP changed during setup; retry with the current container.")
            write(state_file, json.dumps(tx["identity"]))
            print("Magpie private backup: " + str(backup))
            print("Magpie allows the selected application IP only: " + tx["network"]["client"] + "/32 (host-local access is retained).")
        elif action == "rollback":
            failures = []
            try:
                restore(state_file, tx["previous_state"])
                if tx["service_changed"]:
                    restore(drop_file, tx["previous_drop"])
                    run(["systemctl", "--user", "daemon-reload"])
                    run(["magpie", "daemon", "restart"], check=False)
                    env = process_env()
                    require(all(env.get(k) == v for k, v in tx["service_env"].items()), "The service did not restore its previous network environment.")
            except Exception:
                failures.append("service/key-state restore")
            try:
                if tx["new_key"] and tx["identity"]:
                    matches = [row for row in key_rows() if row[1] == tx["identity"]["name"]]
                    require(len(matches) <= 1, "Ambiguous newly created gateway key.")
                    if matches:
                        run(["magpie", "gateway-key", "remove", matches[0][0]])
            except Exception:
                failures.append("new-key revocation (name: " + tx["identity"]["name"] + ")")
            require(not failures, "Magpie rollback needs manual recovery: " + ", ".join(failures) + "; private backup: " + str(backup))
            print("Magpie service configuration and managed key state restored; backup: " + str(backup), file=sys.stderr)
        else:
            raise SetupError("Unknown Magpie setup action.")
except Exception as error:
    print(str(error) if isinstance(error, SetupError) else "Magpie setup failed; no command output or credential details are shown. Keep the private backup for recovery.", file=sys.stderr)
    sys.exit(1)
PY
}

check_magpie_container() {
docker exec -e "MAGPIE_SYNC_STAGE=$stage" "$container" bun -e '
    const fs = require("node:fs");
    const path = require("node:path");
    try {
        const file = path.join(process.env.CODEX_HOME || path.join(process.env.HOME, ".codex"), "config.toml");
        const config = fs.existsSync(file) ? Bun.TOML.parse(fs.readFileSync(file, "utf8")) : {};
        if (config.model_provider !== "infinite_canvas_magpie") {
            if (process.env.MAGPIE_SYNC_STAGE) throw new Error();
            console.log("unmanaged"); process.exit(0);
        }
        if (process.env.MAGPIE_SYNC_STAGE) {
            const gateway = JSON.parse(fs.readFileSync(path.join(process.env.MAGPIE_SYNC_STAGE, "magpie-gateway.json"), "utf8"));
            const provider = config.model_providers?.infinite_canvas_magpie;
            if (config.profile || provider?.base_url !== gateway.base_url || provider?.experimental_bearer_token !== gateway.key || provider?.requires_openai_auth !== false) throw new Error();
        }
        console.log("managed");
    } catch {
        console.error("Container Magpie configuration does not match the managed gateway. Run --magpie-gateway as the Magpie service owner to initialize or repair it.");
        process.exit(1);
    }
'
}
if "$sync_magpie"; then
    provider_mode="$(check_magpie_container)"
    if [[ "$provider_mode" == unmanaged ]]; then
        echo 'Magpie gateway sync skipped: app does not use the managed Magpie provider.'
        exit 0
    fi
    magpie=true
fi

# Non-interactive SSH does not load the service owner's interactive PATH.
if "$magpie" && ! command -v magpie >/dev/null; then
    magpie_pid="$(systemctl --user show magpie.service --property=MainPID --value)"
    [[ "$magpie_pid" =~ ^[1-9][0-9]*$ ]] || { echo 'An active current-user magpie.service is required.' >&2; exit 1; }
    MAGPIE_EXECUTABLE="$(readlink -f "/proc/$magpie_pid/exe")"
    [[ -x "$MAGPIE_EXECUTABLE" ]] || { echo 'Cannot locate the running Magpie executable.' >&2; exit 1; }
    export MAGPIE_EXECUTABLE
fi

# Use the container user so imported credentials remain readable without root/chown.
stage="$(docker exec "$container" sh -eu -c '
    umask 077
    home="${CODEX_HOME:-$HOME/.codex}"
    test -d "$home" && test -w "$home" || { echo "Container CODEX_HOME must exist and be writable." >&2; exit 1; }
    home="$(realpath "$home")"
    mktemp -d "$home/.config-import.XXXXXX"
')"
if ! "$sync_magpie" && ! "$sync_catalog"; then
    tar -C "$source_home" -chf - -- "${files[@]}" | docker exec -i "$container" tar -xf - -C "$stage"

    catalog_source="$(docker exec -e "CODEX_IMPORT_STAGE=$stage" "$container" bun -e '
    try {
        const text = require("node:fs").readFileSync(process.env.CODEX_IMPORT_STAGE + "/config.toml", "utf8");
        const catalog = Bun.TOML.parse(text).model_catalog_json;
        if (catalog !== undefined && (typeof catalog !== "string" || !catalog)) throw new Error();
        process.stdout.write(catalog || "");
    } catch { console.error("Cannot read model_catalog_json from host config.toml; no container files were replaced."); process.exit(1); }
    ')"
    if [[ -n "$catalog_source" ]]; then
        [[ "$catalog_source" == /* ]] || catalog_source="$source_home/$catalog_source"
        [[ -f "$catalog_source" && -r "$catalog_source" ]] || {
            echo 'The host model_catalog_json file is missing or unreadable; fix the host configuration before importing.' >&2
            exit 1
        }
        docker exec -i "$container" sh -eu -c 'umask 077; cat > "$1/imported-model-catalog.json"' sh "$stage" < "$catalog_source"
    fi
fi

catalog_source="${catalog_source:-}"
catalog_updated=false

resolve_host_catalog() {
    local mode="$1"
    if [[ ! -f "$source_home/config.toml" || ! -r "$source_home/config.toml" ]]; then
        if [[ "$mode" == optional ]]; then
            catalog_source=""
            return 0
        fi
        echo "Cannot read $source_home/config.toml; use --source to select the host Codex home." >&2
        return 1
    fi
    local parsed
    parsed="$(docker exec -i "$container" bun -e '
        try {
            const text = require("node:fs").readFileSync(0, "utf8");
            const catalog = Bun.TOML.parse(text).model_catalog_json;
            if (catalog !== undefined && (typeof catalog !== "string" || !catalog)) throw new Error();
            process.stdout.write(catalog || "");
        } catch { console.error("Cannot read model_catalog_json from host config.toml; no container files were replaced."); process.exit(1); }
    ' < "$source_home/config.toml")"
    if [[ -z "$parsed" ]]; then
        catalog_source=""
        return 0
    fi
    [[ "$parsed" == /* ]] || parsed="$source_home/$parsed"
    if [[ ! -f "$parsed" || ! -r "$parsed" ]]; then
        if [[ "$mode" == optional ]]; then
            echo "Warning: host model_catalog_json is missing or unreadable; skipping model catalog sync." >&2
            catalog_source=""
            return 0
        fi
        echo 'The host model_catalog_json file is missing or unreadable; fix the host configuration before syncing.' >&2
        return 1
    fi
    catalog_source="$parsed"
}

sync_model_catalog_file() {
    local mode="$1"
    resolve_host_catalog "$mode" || return 1
    if [[ -z "$catalog_source" ]]; then
        [[ "$mode" == required ]] && echo 'Host config.toml does not define model_catalog_json; skipping model catalog sync.'
        return 0
    fi
    local lock_dir lock_file
    if command -v flock >/dev/null 2>&1; then
        lock_dir="${XDG_STATE_HOME:-$HOME/.local/state}/infinite-canvas"
        if [[ ! -L "$lock_dir" ]]; then
            mkdir -p -m 700 "$lock_dir" 2>/dev/null || true
            lock_file="$lock_dir/model-catalog-sync.lock"
            if [[ -d "$lock_dir" && ! -L "$lock_file" ]]; then
                exec {catalog_lock_fd}<>"$lock_file"
                flock "$catalog_lock_fd"
            fi
        fi
    fi
    docker exec -i "$container" sh -eu -c 'umask 077; cat > "$1/imported-model-catalog.json"' sh "$stage" < "$catalog_source"
    local result
    result="$(docker exec -e "CODEX_IMPORT_STAGE=$stage" "$container" bun -e '
        const fs = require("node:fs");
        const path = require("node:path");
        const { spawnSync } = require("node:child_process");
        const stage = process.env.CODEX_IMPORT_STAGE;
        const home = path.dirname(stage);
        const catalogName = "imported-model-catalog.json";
        const stagedCatalog = path.join(stage, catalogName);
        const liveCatalog = path.join(home, catalogName);
        const liveConfig = path.join(home, "config.toml");
        const fail = message => { console.error(message); process.exit(1); };
        if (!fs.existsSync(liveConfig)) { console.log("skip:no-config"); process.exit(0); }
        let config;
        try { config = Bun.TOML.parse(fs.readFileSync(liveConfig, "utf8")); }
        catch { fail("Cannot parse container config.toml; model catalog was not replaced."); }
        if (config.model_catalog_json !== liveCatalog) { console.log("skip:unmanaged-catalog"); process.exit(0); }
        const stat = fs.lstatSync(liveCatalog, { throwIfNoEntry: false });
        if (stat && !stat.isFile()) fail(`Refusing to replace a symlink or non-file: ${catalogName}`);
        const nextBytes = fs.readFileSync(stagedCatalog);
        if (stat && Buffer.compare(fs.readFileSync(liveCatalog), nextBytes) === 0) {
            console.log("unchanged");
            process.exit(0);
        }
        fs.copyFileSync(liveConfig, path.join(stage, "config.toml"));
        fs.chmodSync(path.join(stage, "config.toml"), 0o600);
        const liveAuth = path.join(home, "auth.json");
        if (fs.existsSync(liveAuth)) {
            fs.copyFileSync(liveAuth, path.join(stage, "auth.json"));
            fs.chmodSync(path.join(stage, "auth.json"), 0o600);
        }
        const validation = spawnSync("codex", ["app-server", "--print-startup-config", "-c", `model_catalog_json=${JSON.stringify(stagedCatalog)}`], {
            env: { ...process.env, CODEX_HOME: stage },
            cwd: "/app/canvas-agent",
            encoding: "utf8",
        });
        if (validation.error || validation.status !== 0) {
            fail("Container Codex could not load the updated model catalog. Existing catalog was kept.");
        }
        fs.chmodSync(stagedCatalog, 0o600);
        fs.renameSync(stagedCatalog, liveCatalog);
        console.log("updated");
    ')"
    case "$result" in
        updated)
            catalog_updated=true
            echo 'Updated container imported-model-catalog.json from host model_catalog_json.'
            ;;
        unchanged)
            echo 'Container model catalog is already up to date.'
            ;;
        skip:*)
            echo 'Model catalog sync skipped: container does not use imported-model-catalog.json.'
            ;;
    esac
}

watcher_script_path() {
    local self_dir parent_dir
    self_dir="$(cd "$(dirname "$0")" && pwd -P)"
    parent_dir="$(dirname "$self_dir")"
    if [[ "$(basename "$parent_dir")" == "releases" ]]; then
        printf '%s\n' "$(dirname "$parent_dir")/current/$(basename "$0")"
    else
        printf '%s\n' "$self_dir/$(basename "$0")"
    fi
}

install_catalog_watcher_units() {
    local mode="$1"
    if [[ -z "$catalog_source" ]]; then
        if [[ "$mode" == required ]]; then
            echo 'Cannot install model catalog watcher: host config.toml does not define a readable model_catalog_json.' >&2
            return 1
        fi
        return 0
    fi
    if [[ "$(uname -s)" != Linux || "$EUID" -eq 0 ]] || ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
        if [[ "$mode" == required ]]; then
            echo 'Installing the model catalog watcher requires Linux, a non-root user and an active systemd --user manager.' >&2
            return 1
        fi
        return 0
    fi
    local watch_project="$project"
    if ! "$project_explicit"; then
        local detected
        detected="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$container" 2>/dev/null || true)"
        if [[ "$detected" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
            watch_project="$detected"
        fi
    fi
    [[ "$watch_project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || {
        echo "Invalid compose project name for watcher: $watch_project" >&2
        return 1
    }
    local script_path source_real catalog_real unit_dir unit_base path_unit service_unit
    script_path="$(watcher_script_path)"
    source_real="$(realpath "$source_home")"
    catalog_real="$(realpath "$catalog_source")"
    for candidate in "$script_path" "$source_real" "$catalog_real"; do
        if [[ "$candidate" == *$'\n'* || "$candidate" == *$'\r'* ]]; then
            echo 'Refusing to install watcher with newline in path.' >&2
            return 1
        fi
    done
    unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    if [[ -L "$unit_dir" ]]; then
        echo "Refusing a symlink systemd user directory: $unit_dir" >&2
        return 1
    fi
    mkdir -p -m 700 "$unit_dir"
    unit_base="${watch_project}-codex-catalog"
    path_unit="$unit_dir/${unit_base}.path"
    service_unit="$unit_dir/${unit_base}.service"
    local marker="# Managed by infinite-canvas Codex import."
    local existing_unit
    for existing_unit in "$path_unit" "$service_unit"; do
        if [[ -L "$existing_unit" || ( -e "$existing_unit" && ! -f "$existing_unit" ) ]]; then
            echo "Refusing to overwrite non-regular unit file: $existing_unit" >&2
            return 1
        fi
        if [[ -f "$existing_unit" ]] && [[ "$(head -n 1 "$existing_unit")" != "$marker" ]]; then
            echo "Refusing to overwrite unmanaged systemd unit: $existing_unit" >&2
            return 1
        fi
    done
    local path_content service_content changed=false tmp_unit
    path_content="${marker}
[Unit]
Description=Watch host Codex model catalog for ${watch_project}

[Path]
PathChanged=${catalog_real}
PathChanged=${source_real}/config.toml

[Install]
WantedBy=default.target
"
    service_content="${marker}
[Unit]
Description=Sync host Codex model catalog into ${watch_project} container

[Service]
Type=oneshot
ExecStart=/usr/bin/env bash \"${script_path//\"/\\\"}\" --project \"${watch_project}\" --source \"${source_real//\"/\\\"}\" --sync-model-catalog
"
    if [[ ! -f "$path_unit" ]] || [[ "$(cat "$path_unit")" != "${path_content%$'\n'}" ]]; then
        tmp_unit="$(mktemp "$unit_dir/.${unit_base}.path.XXXXXX")"
        chmod 600 "$tmp_unit"
        printf '%s' "$path_content" > "$tmp_unit"
        mv -f "$tmp_unit" "$path_unit"
        changed=true
    fi
    if [[ ! -f "$service_unit" ]] || [[ "$(cat "$service_unit")" != "${service_content%$'\n'}" ]]; then
        tmp_unit="$(mktemp "$unit_dir/.${unit_base}.service.XXXXXX")"
        chmod 600 "$tmp_unit"
        printf '%s' "$service_content" > "$tmp_unit"
        mv -f "$tmp_unit" "$service_unit"
        changed=true
    fi
    if "$changed" || ! systemctl --user is-active --quiet "${unit_base}.path"; then
        systemctl --user daemon-reload
        systemctl --user enable --now "${unit_base}.path" >/dev/null
        echo "Enabled model catalog auto-sync watcher: ${unit_base}.path"
    fi
}

if "$sync_catalog"; then
    sync_model_catalog_file required
    if "$install_watcher"; then
        install_catalog_watcher_units required
    fi
    if "$restart" && "$catalog_updated"; then
        docker restart "$container"
        echo 'Application restarted after updating model catalog.'
    fi
    exit 0
fi

if "$magpie"; then
    command -v python3 >/dev/null || { echo 'Magpie setup requires Python 3 on the host.' >&2; exit 1; }
    command -v flock >/dev/null || { echo 'Magpie setup requires flock on the host.' >&2; exit 1; }
    magpie_lock_path="$(magpie_gateway lock)"
    exec {magpie_lock_fd}<>"$magpie_lock_path"
    flock -n "$magpie_lock_fd" || { echo 'Another Magpie gateway import is running; no host changes were made.' >&2; exit 1; }
    if "$sync_magpie"; then
        magpie_backup="$(magpie_gateway begin-sync)"
    else
        magpie_backup="$(magpie_gateway begin)"
    fi
    magpie_gateway prepare
fi

if "$sync_magpie"; then
    check_magpie_container >/dev/null
    echo 'Synchronizing Magpie gateway for the current application container.'
    magpie_gateway activate
    magpie_gateway commit
    magpie_complete=true
    sync_model_catalog_file optional
    if "$install_watcher"; then
        install_catalog_watcher_units required
    else
        install_catalog_watcher_units optional
    fi
    exit 0
fi

# Parse with the runtime already shipped in the image; never print source contents.
apply_config() {
docker exec -e "CODEX_IMPORT_STAGE=$stage" -e "CODEX_IMPORT_MAGPIE=$magpie" -e "CODEX_IMPORT_PHASE=$1" "$container" bun -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { spawnSync } = require("node:child_process");
    const { isDeepStrictEqual } = require("node:util");
    const stage = process.env.CODEX_IMPORT_STAGE;
    const home = path.dirname(stage);
    const catalogName = "imported-model-catalog.json";
    const files = [catalogName, "auth.json", "config.toml"].filter(name => fs.existsSync(path.join(stage, name)));
    const fail = message => { console.error(message); process.exit(1); };
    if (process.env.CODEX_IMPORT_PHASE === "prepare") {
        let config;
        try {
            const configPath = path.join(stage, "config.toml");
            const text = fs.readFileSync(configPath, "utf8");
            config = Bun.TOML.parse(text);
            if (files.includes(catalogName)) {
                const destination = path.join(home, catalogName);
                const updated = text.replace(/^[ \t]*model_catalog_json[ \t]*=[^\r\n]*/m, `model_catalog_json = ${JSON.stringify(destination)}`);
                const parsed = Bun.TOML.parse(updated);
                // Verify the targeted text edit changes no other TOML value.
                if (!isDeepStrictEqual(parsed, { ...config, model_catalog_json: destination })) {
                    fail("Cannot safely rewrite model_catalog_json; use a single-line top-level assignment. No container files were replaced.");
                }
                fs.writeFileSync(configPath, updated, { mode: 0o600 });
                config = parsed;
            }
            if (files.includes("auth.json")) {
                const auth = JSON.parse(fs.readFileSync(path.join(stage, "auth.json"), "utf8"));
                if (!auth || typeof auth !== "object" || Array.isArray(auth)) throw new Error();
            }
            if (process.env.CODEX_IMPORT_MAGPIE === "true") {
                if (config.model_provider !== "magpie" || config.profile) fail("Magpie gateway setup requires the top-level magpie provider without a default profile; host configuration is unchanged.");
                const local = new URL(config.model_providers?.magpie?.base_url);
                if (local.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(local.hostname) || local.port !== "3425" || local.username || local.password) fail("Magpie gateway setup requires a host-local HTTP magpie provider on port 3425.");
                const gateway = JSON.parse(fs.readFileSync(path.join(stage, "magpie-gateway.json"), "utf8"));
                const providerId = "infinite_canvas_magpie";
                if (config.model_providers?.[providerId]) fail("The reserved infinite_canvas_magpie provider already exists in the host config; refusing to overwrite it.");
                const provider = { name: "Magpie (Infinite Canvas)", base_url: gateway.base_url, wire_api: "responses", supports_websockets: false, requires_openai_auth: false, experimental_bearer_token: gateway.key };
                const current = fs.readFileSync(configPath, "utf8");
                let updated = current.replace(/^[ \t]*model_provider[ \t]*=[^\r\n]*/m, `model_provider = ${JSON.stringify(providerId)}`);
                updated += `\n[model_providers.${providerId}]\n` + Object.entries(provider).map(([key, value]) => `${key} = ${JSON.stringify(value)}\n`).join("");
                const parsed = Bun.TOML.parse(updated);
                if (!isDeepStrictEqual(parsed, { ...config, model_provider: providerId, model_providers: { ...config.model_providers, [providerId]: provider } })) fail("Cannot safely configure the container Magpie provider; no live files were replaced.");
                fs.writeFileSync(configPath, updated, { mode: 0o600 });
                config = parsed;
            }
        } catch { fail("Invalid config.toml or auth.json; no container files were replaced."); }
        if (config.cli_auth_credentials_store === "keyring") {
            fail("OS keyring credentials cannot be copied. Configure file-based Codex authentication on the host first.");
        }
        const envNames = new Set();
        for (const provider of Object.values(config.model_providers || {})) {
            for (const name of [provider?.env_key, ...Object.values(provider?.env_http_headers || {})]) {
                if (typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) envNames.add(name);
            }
        }
        const missing = [...envNames].filter(name => !process.env[name]?.trim());
        if (missing.length) console.warn(`Warning: provider environment variables missing in container: ${missing.join(", ")}. Host shell exports are not copied.`);
        if (!files.includes("auth.json") && process.env.CODEX_IMPORT_MAGPIE !== "true") console.warn("Warning: host auth.json is absent; existing container auth.json is unchanged. Host environment and OS keyring credentials are not copied.");

        // Validate staged files with the shipped CLI, before touching the live config.
        const overrides = files.includes(catalogName) ? ["-c", `model_catalog_json=${JSON.stringify(path.join(stage, catalogName))}`] : [];
        const validation = spawnSync("codex", ["app-server", "--print-startup-config", ...overrides], {
            env: { ...process.env, CODEX_HOME: stage },
            cwd: "/app/canvas-agent",
            encoding: "utf8",
        });
        if (validation.error || validation.status !== 0) {
            fail("Container Codex could not load the staged configuration. Check referenced files, credentials and CLI version compatibility. No container files were replaced.");
        }
        process.exit(0);
    }

    const previous = new Set();
    let backup;
    try {
        for (const name of files) {
            const stat = fs.lstatSync(path.join(home, name), { throwIfNoEntry: false });
            if (stat && !stat.isFile()) fail(`Refusing to replace a symlink or non-file: ${name}`);
            if (stat) previous.add(name);
            fs.chmodSync(path.join(stage, name), 0o600);
        }
        backup = fs.mkdtempSync(path.join(home, `config-backup-${new Date().toISOString().replace(/[:.]/g, "-")}-`));
        fs.chmodSync(backup, 0o700);
        for (const name of previous) {
            fs.copyFileSync(path.join(home, name), path.join(backup, name), fs.constants.COPYFILE_EXCL);
            fs.chmodSync(path.join(backup, name), 0o600);
        }
    } catch { fail("Could not prepare a private backup; no container files were replaced."); }

    const installed = [];
    try {
        for (const name of files) {
            fs.renameSync(path.join(stage, name), path.join(home, name));
            installed.push(name);
        }
    } catch {
        let restored = true;
        for (const name of installed.reverse()) {
            try {
                if (previous.has(name)) {
                    fs.copyFileSync(path.join(backup, name), path.join(home, name));
                    fs.chmodSync(path.join(home, name), 0o600);
                } else fs.unlinkSync(path.join(home, name));
            } catch { restored = false; }
        }
        fail(`Import failed; ${restored ? "replaced files were restored" : "automatic restore failed; restore manually"}. Backup: ${backup}`);
    }
    console.log(`Imported: ${files.join(", ")} -> ${home}\nContainer backup: ${backup}\nHost files were preserved.`);
'
}

apply_config prepare
if "$magpie"; then
    magpie_gateway activate
    magpie_gateway commit
fi
apply_config install
magpie_complete=true

if "$install_watcher"; then
    install_catalog_watcher_units required
elif "$magpie"; then
    install_catalog_watcher_units optional
fi

if "$restart"; then
    docker restart "$container"
    echo 'Application restarted. Open a new Codex conversation to verify the provider and authentication.'
else
    printf 'Restart the app when no tasks are running: docker restart %q\n' "$container"
fi
