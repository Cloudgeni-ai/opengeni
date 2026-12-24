# simland.sh <base main> <head>: land both batches as one squash commit per PR, then merge <head> on top
cur=$1
for b in 6b55f1d0ee 681be2a3d1; do
  tip=$b; prs=$(git log -1 --format=%s $tip | grep -oE '#[0-9]+' | tr -d '#')
  for n in $prs; do
    m=$(git log --merges --format=%H --grep="merge #$n\$" $1..$tip | head -1); [ -z "$m" ] && { echo "no merge for $n"; continue; }
    h=$(git rev-parse $m^2); t=$(git rev-parse $m^{tree})

    cur=$(git commit-tree $t -p $cur -m "#$n")
  done
  if [ "$(git rev-parse $cur^{tree})" = "$(git rev-parse $tip^{tree})" ]; then echo "$b: same content after its PRs"; else echo "$b differs:"; git diff --stat $cur $tip | tail -5; cur=$(git commit-tree $tip^{tree} -p $cur -m manifest); fi
done
echo "simulated main $cur"; git merge-tree --write-tree --name-only $cur $2 > /tmp/oq-shm/qt/sl.out; echo "merge exit $?"; sed -n '2,/^$/p' /tmp/oq-shm/qt/sl.out
[ "$(head -1 /tmp/oq-shm/qt/sl.out)" = "$(git rev-parse $2^{tree})" ] && echo "merged content = head"
