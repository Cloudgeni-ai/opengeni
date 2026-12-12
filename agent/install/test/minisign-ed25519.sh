# Sourced by the install tests (POSIX sh and bash). Makes a throwaway minisign
# key pair that is always Ed25519.
#
# Every verifier the installers use (an installed minisign or rsign2, OpenSSL,
# the pinned 0.11 bootstrap) reads minisign's Ed25519 format, and releases are
# signed with an Ed25519 key. minisign 2.x makes an SLH-DSA (post-quantum) key
# pair by default and needs -E for Ed25519; minisign 0.x has no -E and always
# makes Ed25519. The key is checked afterwards, so a tool that makes anything
# else fails here with a clear message instead of later in a signing step.

# minisign_ed25519_keygen <minisign> <public key file> <secret key file>
minisign_ed25519_keygen() {
  _mk_help="$("$1" -h 2>&1 || true)"
  case "$_mk_help" in
    *"
-E "*) _mk_ed25519=-E ;;
    *) _mk_ed25519= ;;
  esac
  "$1" -G $_mk_ed25519 -W -p "$2" -s "$3" >/dev/null
  # A minisign public key is base64 of the algorithm tag first: "Ed" -> "RW".
  case "$(sed -n '2p' "$2")" in
    RW*) ;;
    *)
      echo "$("$1" -v 2>&1 || true) did not make an Ed25519 key pair" >&2
      return 1
      ;;
  esac
}
