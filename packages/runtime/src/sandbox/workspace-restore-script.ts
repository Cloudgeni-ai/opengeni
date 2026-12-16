import {
  WORKSPACE_RESTORE_BACKUP_PREFIX,
  WORKSPACE_RESTORE_STAGING_PREFIX,
} from "./workspace-tar-excludes";

/**
 * The in-box Python program that replaces /workspace with a verified portable
 * tar: it extracts into a staging folder beside /workspace, keeps the excluded
 * paths, and swaps the folders so a failed restore leaves the old tree whole.
 * Its arguments are the archive path, the workspace root, the staging and
 * backup paths, the member and byte limits and the newline-separated excluded
 * paths.
 */
export function archiveRestoreScript(): string {
  return String.raw`
import errno, os, shutil, sys, tarfile
archive, root, staging, backup, max_members, max_bytes, excluded_raw = sys.argv[1:]
max_members = int(max_members)
max_bytes = int(max_bytes)
excluded = [p for p in excluded_raw.split("\n") if p]
reserved_prefixes = (${JSON.stringify(WORKSPACE_RESTORE_STAGING_PREFIX)}, ${JSON.stringify(WORKSPACE_RESTORE_BACKUP_PREFIX)})

def logical(name):
    name = name.replace("\\", "/")
    while name.startswith("./"):
        name = name[2:]
    if name in ("", "."):
        return ""
    if name.startswith("/"):
        raise ValueError("absolute archive member")
    normalized = os.path.normpath(name).replace("\\", "/")
    if normalized == ".." or normalized.startswith("../"):
        raise ValueError("escaping archive member")
    return normalized

def protected(name):
    return any(name == p or name.startswith(p + "/") for p in excluded)

def reserved(name):
    first = name.split("/", 1)[0]
    return any(first.startswith(prefix) for prefix in reserved_prefixes)

def workspace_child(path, prefix):
    root_abs = os.path.abspath(root)
    path_abs = os.path.abspath(path)
    if os.path.dirname(path_abs) != root_abs:
        raise ValueError("restore workspace path escaped root")
    if not os.path.basename(path_abs).startswith(prefix):
        raise ValueError("restore workspace path has an invalid prefix")
    return path_abs

def exists(path):
    return os.path.lexists(path)

def is_tree(path):
    return os.path.isdir(path) and not os.path.islink(path)

def remove(path):
    if is_tree(path):
        shutil.rmtree(path)
    elif exists(path):
        os.unlink(path)

class IncompleteMoveError(Exception):
    pass

def move(src, dst):
    # Overlayfs refuses to rename a directory that comes from a lower image
    # layer (EXDEV), so such an entry is copied and then removed. A failed
    # copy removes what it wrote and leaves src as it was. A failed removal
    # raises IncompleteMoveError: dst holds the full copy, src what is left of it.
    try:
        os.replace(src, dst)
        return
    except OSError as error:
        if error.errno != errno.EXDEV:
            raise
    if exists(dst):
        raise FileExistsError(errno.EEXIST, "restore destination already exists", dst)
    try:
        if is_tree(src):
            shutil.copytree(src, dst, symlinks=True)
        else:
            shutil.copy2(src, dst, follow_symlinks=False)
    except BaseException:
        try:
            remove(dst)
        except Exception:
            pass
        raise
    try:
        remove(src)
    except Exception as error:
        raise IncompleteMoveError("could not remove the source of a copied entry: " + str(error)) from error

def swap(src, dst, name, moved, incomplete):
    try:
        move(src, dst)
    except IncompleteMoveError:
        moved.append(name)
        incomplete.add(name)
        raise
    moved.append(name)

def put_back(src, dst, name, incomplete):
    # An incompletely moved entry left a part of itself at dst; src is whole.
    if name in incomplete and exists(src):
        remove(dst)
    if exists(src):
        move(src, dst)

with tarfile.open(archive, "r:*") as tf:
    members = tf.getmembers()
    if max_members >= 0 and len(members) > max_members:
        raise ValueError("archive member limit exceeded")
    total = 0
    checked = []
    for member in members:
        name = logical(member.name)
        if protected(name):
            raise ValueError("archive contains an ephemeral path")
        if reserved(name):
            raise ValueError("archive contains a reserved restore path")
        if not (member.isdir() or member.isreg()):
            raise ValueError("archive contains a non-file member")
        if member.isreg():
            total += member.size
            if max_bytes >= 0 and total > max_bytes:
                raise ValueError("archive extracted-byte limit exceeded")
        checked.append((member, name))
    shutil.rmtree(staging, ignore_errors=True)
    os.makedirs(staging, mode=0o700, exist_ok=False)
    for member, name in checked:
        target = os.path.join(staging, name)
        if member.isdir():
            os.makedirs(target, exist_ok=True)
            os.chmod(target, member.mode & 0o777)
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        source = tf.extractfile(member)
        if source is None:
            raise ValueError("archive file has no content")
        with source, open(target, "wb") as dest:
            shutil.copyfileobj(source, dest)
        os.chmod(target, member.mode & 0o777)

if not os.path.isdir(root):
    raise ValueError("workspace root does not exist")
staging = workspace_child(staging, ${JSON.stringify(WORKSPACE_RESTORE_STAGING_PREFIX)})
backup = workspace_child(backup, ${JSON.stringify(WORKSPACE_RESTORE_BACKUP_PREFIX)})
shutil.rmtree(backup, ignore_errors=True)
os.makedirs(backup, mode=0o700, exist_ok=False)
moved_old = []
moved_new = []
incomplete_old = set()
incomplete_new = set()
try:
    for name in sorted(os.listdir(root)):
        if name in (os.path.basename(staging), os.path.basename(backup)):
            continue
        swap(os.path.join(root, name), os.path.join(backup, name), name, moved_old, incomplete_old)
    for name in sorted(os.listdir(staging)):
        swap(os.path.join(staging, name), os.path.join(root, name), name, moved_new, incomplete_new)
except Exception as swap_error:
    rollback_errors = []
    for name in reversed(moved_new):
        try:
            put_back(os.path.join(root, name), os.path.join(staging, name), name, incomplete_new)
        except Exception as error:
            rollback_errors.append(str(error))
    for name in reversed(moved_old):
        try:
            put_back(os.path.join(backup, name), os.path.join(root, name), name, incomplete_old)
        except Exception as error:
            rollback_errors.append(str(error))
    if rollback_errors:
        raise RuntimeError("workspace restore rollback failed: " + "; ".join(rollback_errors)) from swap_error
    raise
shutil.rmtree(backup)
shutil.rmtree(staging)
`;
}
