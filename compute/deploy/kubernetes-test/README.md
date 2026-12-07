# Compute host on Kubernetes: test manifest

`compute-host-daemonset.yaml` is a TEST manifest from the self-hosting
assessment. It is not a supported install path. It was used to run the
compute host agent on a GKE and an AKS node pool.

It runs a privileged installer pod on every node labelled
`compute.opengeni.ai/host=true` (and tolerates the taint of the same key).
The pod unpacks the host bundle onto the node and runs `install.sh` in the
node's namespaces, so the agent, the guard and the Firecracker VMs run as the
node's own systemd units, outside kubelet's pods.

## Placeholders

- `${CONTROL_URL}`: the compute-control hosts endpoint.
- `${BUNDLE_URL}`, `${BUNDLE_SHA256}`: the host bundle and its SHA-256.
- `${BASE_IMAGE}`: the base image reference.
- `${ARCHIVE}`: the sandbox archive (remote storage).
- `${ZONE}`: the host's zone.
- `${STATE_DEVICE}`: the state device, or `temp-disk` for the Azure resource
  disk (reformatted).
- `${MEMORY_TOTAL_MIB}`: the memory the host may give sandboxes.
- `${HUGE_PAGES}`: the huge pages the host reserves.
- `${HOST_ARGS}`: extra host agent arguments (for example `--block`).
- `${EXTRA_ENV}`: extra `host.env` lines, base64.

The manifest also expects a Secret `compute-host-ca` (key `ca.pem`) in the
`compute-host` namespace, and optionally a Secret `compute-host-certs` (see
below).

## Rendering

It was rendered envsubst-style: each `${NAME}` placeholder is replaced by the
environment variable of that name (empty when unset); nothing else is
touched. Plain `envsubst` would also replace the installer script's own
variables (`$host`, `$dir`), so restrict it to the placeholders:

```sh
envsubst '${CONTROL_URL} ${BUNDLE_URL} ${BUNDLE_SHA256} ${BASE_IMAGE} ${ARCHIVE} ${ZONE} ${STATE_DEVICE} ${MEMORY_TOTAL_MIB} ${HUGE_PAGES} ${HOST_ARGS} ${EXTRA_ENV}' \
  <compute-host-daemonset.yaml | kubectl apply -f -
```

## Known gaps

- (a) The cluster autoscaler removes compute nodes, because it does not see
  the Firecracker VMs on them. The node pool needs the scale-down-disabled
  annotation or placeholder pods.
- (b) Kubelet counts huge pages only when it starts, so the installer
  restarts kubelet once after the host reserves them.
- (c) `kubectl drain` and cordon do not drain the compute host. The host must
  be drained through compute-control's API.
- (d) Off GCP, the first host certificate needs a manual CSR round trip: the
  request `install.sh` leaves on the node is issued out of band and the
  certificate is put in the Secret `compute-host-certs` under the node's name.
- (e) GKE admits `system-node-critical` only in `kube-system`, so the
  manifest defines its own PriorityClass.
- (f) In the GKE drain test, the API drain moved idle sandboxes to remote
  storage at once, but an awake sandbox stayed until it slept.
