{{- define "opengeni.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "opengeni.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.labels" -}}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "opengeni.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "opengeni.selectorLabels" -}}
app.kubernetes.io/name: {{ include "opengeni.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/*
A component's podLabels for its pod template. Keys the chart sets on its pods
(the selector, the component and the worker role) are refused: a second value
would be a duplicate key, and a changed selector label orphans the pods.
*/}}
{{- define "opengeni.podLabels" -}}
{{- range $key, $_ := . -}}
{{- if has $key (list "app.kubernetes.io/name" "app.kubernetes.io/instance" "app.kubernetes.io/component" "opengeni.ai/worker-role") -}}
{{- fail (printf "podLabels must not set %s: the chart sets it on its pods" $key) -}}
{{- end -}}
{{- end -}}
{{- toYaml . -}}
{{- end -}}

{{- define "opengeni.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "opengeni.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
The STS session name the pods' AWS SDK uses with a web identity role (IRSA):
config.AWS_ROLE_SESSION_NAME, or the release's full name. One stable name keeps
the pod role's usage under one principal in CloudTrail and CUR, instead of a new
aws-sdk-js-session-<time> at each credential refresh. "" leaves it unset (an
empty name would reach STS as an invalid one). Only an explicit name is
validated; the derived one is made STS-valid (a one-character full name gets an
opengeni- prefix), so no existing release fails to render. Per-person Bedrock
attribution names its own og-user-… sessions and is unaffected.
*/}}
{{- define "opengeni.awsRoleSessionName" -}}
{{- if hasKey .Values.config "AWS_ROLE_SESSION_NAME" -}}
{{- $name := toString (index .Values.config "AWS_ROLE_SESSION_NAME" | default "") -}}
{{- if and $name (not (regexMatch "^[\\w+=,.@-]{2,64}$" $name)) -}}
{{- fail "config.AWS_ROLE_SESSION_NAME must be 2 to 64 letters, digits or +=,.@_- (an STS role session name), or \"\" to leave it unset" -}}
{{- end -}}
{{- $name -}}
{{- else -}}
{{- $name := regexReplaceAll "[^\\w+=,.@-]" (include "opengeni.fullname" .) "-" -}}
{{- if lt (len $name) 2 -}}
{{- $name = printf "opengeni-%s" $name -}}
{{- end -}}
{{- $name | trunc 64 -}}
{{- end -}}
{{- end -}}

{{/*
publicUrl without a trailing slash, or "". Fails with the setting to fix when
it is not an http(s) origin.
*/}}
{{- define "opengeni.publicUrl" -}}
{{- $url := trimSuffix "/" (toString (.Values.publicUrl | default "")) -}}
{{- if $url -}}
{{- $parsed := urlParse $url -}}
{{- if or (not (has $parsed.scheme (list "http" "https"))) (not $parsed.hostname) $parsed.path $parsed.query $parsed.fragment $parsed.userinfo -}}
{{- fail (printf "publicUrl must be the address people open, with no path, for example https://opengeni.example.com (it is %q)" $url) -}}
{{- end -}}
{{- end -}}
{{- $url -}}
{{- end -}}

{{/*
The Ingress hosts as JSON. With publicUrl, one host for that address with the
routes of ingress.hosts plus the built-in services that browsers and Connected
Machines reach there; otherwise ingress.hosts as given.
*/}}
{{- define "opengeni.ingressHosts" -}}
{{- $url := include "opengeni.publicUrl" . -}}
{{- if and $url .Values.ingress.enabled -}}
{{- $hostNames := dict -}}
{{- range .Values.ingress.hosts -}}
{{- if .host -}}
{{- $_ := set $hostNames (toString .host) true -}}
{{- end -}}
{{- end -}}
{{- if gt (len $hostNames) 1 -}}
{{- fail (printf "publicUrl serves every route on one host, but ingress.hosts names %d hosts (%s). Unset publicUrl and set config.OPENGENI_PUBLIC_BASE_URL and the service URLs yourself, or list one host." (len $hostNames) (keys $hostNames | sortAlpha | join ", ")) -}}
{{- end -}}
{{- $paths := list -}}
{{- $seen := dict -}}
{{- range .Values.ingress.hosts -}}
{{- range .paths -}}
{{- if not (hasKey $seen (toString .path)) -}}
{{- $_ := set $seen (toString .path) true -}}
{{- $paths = append $paths . -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $extra := list -}}
{{- if and .Values.garage.enabled (not .Values.garage.publicEndpoint) -}}
{{- $extra = append $extra (dict "path" (printf "/%s" .Values.garage.bucket) "pathType" "Prefix" "service" "garage" "portName" "api") -}}
{{- end -}}
{{- if and .Values.relay.enabled (not .Values.selfhosted.relayUrl) -}}
{{- $extra = append $extra (dict "path" "/stream" "pathType" "Prefix" "service" "relay" "portName" "wss") -}}
{{- end -}}
{{- if and .Values.selfhosted.enabled .Values.nats.enabled .Values.nats.authCallout.enabled (not .Values.selfhosted.natsUrl) -}}
{{- $extra = append $extra (dict "path" "/nats" "pathType" "Prefix" "service" "nats" "portName" "websocket") -}}
{{- end -}}
{{- range $extra -}}
{{- if not (hasKey $seen .path) -}}
{{- $_ := set $seen .path true -}}
{{- $paths = append $paths . -}}
{{- end -}}
{{- end -}}
{{- toJson (list (dict "host" (urlParse $url).hostname "paths" $paths)) -}}
{{- else -}}
{{- toJson (.Values.ingress.hosts | default list) -}}
{{- end -}}
{{- end -}}

{{/* ingress.tls as JSON; with an https publicUrl and no ingress.tls, a certificate in <release>-tls. */}}
{{- define "opengeni.ingressTls" -}}
{{- $url := include "opengeni.publicUrl" . -}}
{{- if and .Values.ingress.enabled (not .Values.ingress.tls) (hasPrefix "https://" $url) -}}
{{- toJson (list (dict "hosts" (list (urlParse $url).hostname) "secretName" (printf "%s-tls" (include "opengeni.fullname" .)))) -}}
{{- else -}}
{{- toJson (.Values.ingress.tls | default list) -}}
{{- end -}}
{{- end -}}

{{/*
"true" when control workers convert document/presentation exports to PDF: an
explicit config.OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED (read like the
config's own booleans) wins, else it follows the materializer and the workers.
*/}}
{{- define "opengeni.artifactPdfConversionDeployed" -}}
{{- if hasKey .Values.config "OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED" -}}
{{- has (lower (trim (toString (index .Values.config "OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED")))) (list "true" "1" "yes" "y" "on") -}}
{{- else -}}
{{- and .Values.artifactMaterializer.enabled .Values.worker.enabled -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.priorityClassName" -}}
{{- $explicit := .explicit | default "" -}}
{{- if $explicit -}}
{{- $explicit -}}
{{- else if .root.Values.priorityClasses.enabled -}}
{{- printf "%s-%s" (include "opengeni.fullname" .root) .tier | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.image" -}}
{{- $registry := .root.Values.global.imageRegistry -}}
{{- $repository := .image.repository -}}
{{- if $registry -}}
{{- $repository = printf "%s/%s" ($registry | trimSuffix "/") .image.repository -}}
{{- end -}}
{{- $tag := .image.tag | default .root.Chart.AppVersion -}}
{{- if .image.digest -}}
{{- printf "%s:%s@%s" $repository $tag .image.digest -}}
{{- else -}}
{{- printf "%s:%s" $repository $tag -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.secretName" -}}
{{- if .Values.secret.create -}}
{{- printf "%s-runtime" (include "opengeni.fullname" .) -}}
{{- else -}}
{{- .Values.secret.existingSecret -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.migrationSecretName" -}}
{{- if .Values.migrations.secret.existingSecret -}}
{{- .Values.migrations.secret.existingSecret -}}
{{- else -}}
{{- include "opengeni.secretName" . -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.postgresSecretName" -}}
{{- if .Values.postgres.auth.existingSecret -}}
{{- .Values.postgres.auth.existingSecret -}}
{{- else -}}
{{- printf "%s-postgres" (include "opengeni.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.temporalPostgresSecretName" -}}
{{- if .Values.temporal.postgres.existingSecret -}}
{{- .Values.temporal.postgres.existingSecret -}}
{{- else -}}
{{- include "opengeni.postgresSecretName" . -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.minioSecretName" -}}
{{- if .Values.minio.auth.existingSecret -}}
{{- .Values.minio.auth.existingSecret -}}
{{- else -}}
{{- printf "%s-minio" (include "opengeni.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.garageSecretName" -}}
{{- if .Values.garage.auth.existingSecret -}}
{{- .Values.garage.auth.existingSecret -}}
{{- else -}}
{{- printf "%s-garage" (include "opengeni.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.assertExclusiveObjectStorageFixture" -}}
{{- if and .Values.garage.enabled .Values.minio.enabled -}}
{{- fail "Enable only one in-cluster object-storage fixture: set garage.enabled or minio.enabled, not both" -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.desktopImageRef" -}}
{{- $fromDesktop := index ((.Values.desktop) | default dict) "imageRef" | default "" -}}
{{- if $fromDesktop -}}
{{- $fromDesktop -}}
{{- else -}}
{{- index .Values.config "OPENGENI_MODAL_IMAGE_REF" | default "" -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.assertDesktopModalImagePin" -}}
{{- $backend := index .Values.config "OPENGENI_SANDBOX_BACKEND" | default "" -}}
{{- $desktop := index .Values.config "OPENGENI_SANDBOX_DESKTOP_ENABLED" | default "false" | toString -}}
{{- if and (eq $backend "modal") (or (eq $desktop "true") (eq $desktop "True") (eq $desktop "1")) -}}
{{- $pin := include "opengeni.desktopImageRef" . -}}
{{- if not (regexMatch "@sha256:[0-9a-f]{64}$" $pin) -}}
{{- fail "desktop.imageRef (or config.OPENGENI_MODAL_IMAGE_REF) must be a digest-pinned docker/desktop.Dockerfile image when OPENGENI_SANDBOX_BACKEND=modal and OPENGENI_SANDBOX_DESKTOP_ENABLED=true. Do not point Modal Computer/Browser at the official headless opengeni-sandbox image." -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.postgresHost" -}}
{{- printf "%s-postgres" (include "opengeni.fullname" .) -}}
{{- end -}}

{{- define "opengeni.temporalPostgresHost" -}}
{{- if .Values.temporal.postgres.host -}}
{{- .Values.temporal.postgres.host -}}
{{- else -}}
{{- include "opengeni.postgresHost" . -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.minioEndpoint" -}}
{{- if .Values.minio.publicEndpoint -}}
{{- .Values.minio.publicEndpoint -}}
{{- else -}}
{{- printf "http://%s-minio:%d" (include "opengeni.fullname" .) (.Values.minio.service.apiPort | int) -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.minioInternalEndpoint" -}}
{{- printf "http://%s-minio:%d" (include "opengeni.fullname" .) (.Values.minio.service.apiPort | int) -}}
{{- end -}}

{{- define "opengeni.minioSandboxEndpoint" -}}
{{- if .Values.minio.sandboxEndpoint -}}
{{- .Values.minio.sandboxEndpoint -}}
{{- else -}}
{{- include "opengeni.minioEndpoint" . -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.garageEndpoint" -}}
{{- if .Values.garage.publicEndpoint -}}
{{- .Values.garage.publicEndpoint -}}
{{- else if and .Values.ingress.enabled (include "opengeni.publicUrl" .) -}}
{{- include "opengeni.publicUrl" . -}}
{{- else -}}
{{- printf "http://%s-garage:%d" (include "opengeni.fullname" .) (.Values.garage.service.apiPort | int) -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.garageInternalEndpoint" -}}
{{- printf "http://%s-garage:%d" (include "opengeni.fullname" .) (.Values.garage.service.apiPort | int) -}}
{{- end -}}

{{- define "opengeni.garageSandboxEndpoint" -}}
{{- if .Values.garage.sandboxEndpoint -}}
{{- .Values.garage.sandboxEndpoint -}}
{{- else -}}
{{- include "opengeni.garageEndpoint" . -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.objectStorageInternalEndpoint" -}}
{{- include "opengeni.assertExclusiveObjectStorageFixture" . -}}
{{- if .Values.garage.enabled -}}
{{- include "opengeni.garageInternalEndpoint" . -}}
{{- else if .Values.minio.enabled -}}
{{- include "opengeni.minioInternalEndpoint" . -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.objectStoragePublicEndpoint" -}}
{{- include "opengeni.assertExclusiveObjectStorageFixture" . -}}
{{- if .Values.garage.enabled -}}
{{- include "opengeni.garageEndpoint" . -}}
{{- else if .Values.minio.enabled -}}
{{- include "opengeni.minioEndpoint" . -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.objectStorageSandboxEndpoint" -}}
{{- include "opengeni.assertExclusiveObjectStorageFixture" . -}}
{{- if .Values.garage.enabled -}}
{{- include "opengeni.garageSandboxEndpoint" . -}}
{{- else if .Values.minio.enabled -}}
{{- include "opengeni.minioSandboxEndpoint" . -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.objectStorageSecretName" -}}
{{- if .Values.garage.enabled -}}
{{- include "opengeni.garageSecretName" . -}}
{{- else if .Values.minio.enabled -}}
{{- include "opengeni.minioSecretName" . -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.objectStorageAccessKeyKey" -}}
{{- if .Values.garage.enabled -}}
{{- .Values.garage.auth.accessKeyKey -}}
{{- else if .Values.minio.enabled -}}
{{- .Values.minio.auth.accessKeyKey -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.objectStorageSecretKeyKey" -}}
{{- if .Values.garage.enabled -}}
{{- .Values.garage.auth.secretKeyKey -}}
{{- else if .Values.minio.enabled -}}
{{- .Values.minio.auth.secretKeyKey -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.objectStorageBucket" -}}
{{- if .Values.garage.enabled -}}
{{- .Values.garage.bucket -}}
{{- else if .Values.minio.enabled -}}
{{- .Values.minio.bucket -}}
{{- end -}}
{{- end -}}

{{- define "opengeni.objectStorageS3Provider" -}}
{{- if .Values.garage.enabled -}}
Other
{{- else if .Values.minio.enabled -}}
Minio
{{- end -}}
{{- end -}}

{{- define "opengeni.garageToml" -}}
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"

replication_factor = 1

rpc_bind_addr = "[::]:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = {{ .Values.garage.auth.rpcSecret | quote }}

[s3_api]
s3_region = "us-east-1"
api_bind_addr = "[::]:{{ .Values.garage.service.apiPort | int }}"
root_domain = ".s3.garage.localhost"

[s3_web]
bind_addr = "[::]:3902"
root_domain = ".web.garage.localhost"
index = "index.html"

[admin]
api_bind_addr = "127.0.0.1:3903"
{{- end -}}

{{/* Release identity is non-secret and must survive ordinary Helm rendering,
not exist only as a canary post-renderer mutation. */}}
{{- define "opengeni.deploymentRevisionEnv" -}}
{{- with .Values.config.OPENGENI_DEPLOYMENT_REVISION }}
- name: OPENGENI_DEPLOYMENT_REVISION
  value: {{ . | quote }}
{{- end }}
{{- end -}}

{{/*
Optional error reporting for pods that don't load the runtime ConfigMap (the
artifact materializer): the same values the ConfigMap renders, config.* first.
*/}}
{{- define "opengeni.errorReportingEnv" -}}
{{- $sentry := ((.Values.observability).sentry) | default dict }}
{{- with (index .Values.config "OPENGENI_SENTRY_DSN" | default $sentry.dsn) }}
- name: OPENGENI_SENTRY_DSN
  value: {{ . | quote }}
{{- end }}
{{- with (index .Values.config "OPENGENI_SENTRY_ENVIRONMENT" | default $sentry.environment) }}
- name: OPENGENI_SENTRY_ENVIRONMENT
  value: {{ . | quote }}
{{- end }}
{{- end -}}

{{/*
The live web Deployment as JSON: "{}" on a fresh install and in offline renders
(`helm template`, client dry runs), where lookup returns nothing. This is the
only lookup of the previous-asset chain, so chart tests can substitute it.
*/}}
{{- define "opengeni.webLiveDeployment" -}}
{{- lookup "apps/v1" "Deployment" .Release.Namespace (printf "%s-web" (include "opengeni.fullname" .)) | toJson -}}
{{- end -}}

{{/*
Previous web images whose hashed assets new web pods keep serving, newest
first, as a JSON list. Explicit web.previousAssets.images win; otherwise the
live web Deployment's image followed by the images it already carried (its
opengeni.ai/previous-web-images annotation). The list is de-duplicated, never
contains the image being deployed, and holds at most web.previousAssets.maxImages.
*/}}
{{- define "opengeni.webPreviousAssetImages" -}}
{{- $settings := .Values.web.previousAssets | default dict -}}
{{- $max := int ($settings.maxImages | default 0) -}}
{{- $current := include "opengeni.image" (dict "root" . "image" .Values.web.image) -}}
{{- $candidates := list -}}
{{- if and $settings.enabled (gt $max 0) -}}
{{- if $settings.images -}}
{{- $candidates = $settings.images -}}
{{- else -}}
{{- $live := include "opengeni.webLiveDeployment" . | fromJson -}}
{{- range (dig "spec" "template" "spec" "containers" (list) $live) -}}
{{- if eq (toString .name) "web" -}}
{{- $candidates = append $candidates (toString .image) -}}
{{- end -}}
{{- end -}}
{{- $carried := dig "metadata" "annotations" "opengeni.ai/previous-web-images" "" $live -}}
{{- $candidates = concat $candidates (splitList "," (toString $carried)) -}}
{{- end -}}
{{- end -}}
{{- $images := list -}}
{{- range $candidates -}}
{{- $image := trim (toString .) -}}
{{- if and $image (ne $image $current) (not (has $image $images)) (lt (len $images) $max) -}}
{{- $images = append $images $image -}}
{{- end -}}
{{- end -}}
{{- toJson $images -}}
{{- end -}}

{{- define "opengeni.generatedRuntimeEnv" -}}
{{- $root := . -}}
{{- $objectStorageEndpoint := "" -}}
{{- $includeDatabaseUrl := true -}}
{{- $includeObjectStorage := true -}}
{{- if hasKey . "root" -}}
{{- $root = .root -}}
{{- $objectStorageEndpoint = .objectStorageEndpoint -}}
{{- if hasKey . "includeDatabaseUrl" -}}
{{- $includeDatabaseUrl = .includeDatabaseUrl -}}
{{- end -}}
{{- if hasKey . "includeObjectStorage" -}}
{{- $includeObjectStorage = .includeObjectStorage -}}
{{- end -}}
{{- else if $root.Values.garage.enabled -}}
{{- $objectStorageEndpoint = include "opengeni.objectStoragePublicEndpoint" $root -}}
{{- else if $root.Values.minio.enabled -}}
{{- $objectStorageEndpoint = include "opengeni.objectStoragePublicEndpoint" $root -}}
{{- end -}}
{{- if and $includeDatabaseUrl $root.Values.postgres.enabled }}
{{- if $root.Values.postgres.runtime.existingSecret }}
- name: OPENGENI_DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ $root.Values.postgres.runtime.existingSecret }}
      key: {{ $root.Values.postgres.runtime.databaseUrlKey }}
{{- else }}
- name: OPENGENI_POSTGRES_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ include "opengeni.postgresSecretName" $root }}
      key: {{ $root.Values.postgres.auth.passwordKey }}
- name: OPENGENI_DATABASE_URL
  value: {{ printf "postgres://%s:$(OPENGENI_POSTGRES_PASSWORD)@%s:%d/%s" $root.Values.postgres.auth.username (include "opengeni.postgresHost" $root) ($root.Values.postgres.service.port | int) $root.Values.postgres.auth.database | quote }}
{{- end }}
{{- end }}
{{- if $root.Values.temporal.enabled }}
- name: OPENGENI_TEMPORAL_HOST
  value: {{ printf "%s-temporal:%d" (include "opengeni.fullname" $root) ($root.Values.temporal.service.port | int) | quote }}
{{- end }}
{{- include "opengeni.assertExclusiveObjectStorageFixture" $root }}
{{- if and $includeObjectStorage (or $root.Values.garage.enabled $root.Values.minio.enabled) }}
- name: OPENGENI_OBJECT_STORAGE_ENDPOINT
  value: {{ $objectStorageEndpoint | quote }}
- name: OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT
  value: {{ include "opengeni.objectStorageInternalEndpoint" $root | quote }}
- name: OPENGENI_OBJECT_STORAGE_SANDBOX_ENDPOINT
  value: {{ include "opengeni.objectStorageSandboxEndpoint" $root | quote }}
- name: OPENGENI_OBJECT_STORAGE_BACKEND
  value: s3-compatible
- name: OPENGENI_OBJECT_STORAGE_BUCKET
  value: {{ include "opengeni.objectStorageBucket" $root | quote }}
- name: OPENGENI_OBJECT_STORAGE_REGION
  value: "us-east-1"
- name: OPENGENI_OBJECT_STORAGE_S3_PROVIDER
  value: {{ include "opengeni.objectStorageS3Provider" $root | quote }}
- name: OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE
  value: "true"
- name: OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID
  valueFrom:
    secretKeyRef:
      name: {{ include "opengeni.objectStorageSecretName" $root }}
      key: {{ include "opengeni.objectStorageAccessKeyKey" $root }}
- name: OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY
  valueFrom:
    secretKeyRef:
      name: {{ include "opengeni.objectStorageSecretName" $root }}
      key: {{ include "opengeni.objectStorageSecretKeyKey" $root }}
{{- end }}
{{- end -}}

{{- define "opengeni.topologySpreadConstraints" -}}
{{- $root := .root -}}
{{- $component := .component -}}
{{- $values := .values -}}
{{- if $values.topologySpreadConstraints.enabled }}
- maxSkew: {{ $values.topologySpreadConstraints.maxSkew }}
  topologyKey: {{ $values.topologySpreadConstraints.topologyKey | quote }}
  whenUnsatisfiable: {{ $values.topologySpreadConstraints.whenUnsatisfiable }}
  labelSelector:
    matchLabels:
      {{- include "opengeni.selectorLabels" $root | nindent 6 }}
      app.kubernetes.io/component: {{ $component }}
{{- end }}
{{- end -}}

{{- define "opengeni.httpProbe" -}}
{{- $probe := .probe -}}
httpGet:
  path: {{ $probe.path | quote }}
  port: http
initialDelaySeconds: {{ $probe.initialDelaySeconds | default 0 }}
periodSeconds: {{ $probe.periodSeconds | default 10 }}
timeoutSeconds: {{ $probe.timeoutSeconds | default 1 }}
failureThreshold: {{ $probe.failureThreshold | default 3 }}
{{- end -}}

{{/*
Deployment replica count. When an HPA owns the Deployment, rendering a fixed
`replicas` would make every `helm upgrade` (including config-only upgrades)
scale the live Deployment back to `replicaCount` until the HPA reacts, killing
the pods (and in-flight turns) above that count. So with autoscaling enabled,
keep the live replica count during upgrades and omit the field otherwise
(fresh install or `helm template`), leaving the HPA in charge.
*/}}
{{- define "opengeni.replicas" -}}
{{- if (.autoscaling | default dict).enabled -}}
{{- $live := lookup "apps/v1" "Deployment" .root.Release.Namespace .name -}}
{{- if and $live $live.spec $live.spec.replicas }}
replicas: {{ $live.spec.replicas }}
{{- end -}}
{{- else }}
replicas: {{ .replicaCount }}
{{- end -}}
{{- end -}}

{{/*
NATS least privilege (files/nats-permissions.json): every component signs in
as its own NATS user, limited to its own subjects.

The pod template annotations of the NATS clients. nats-component-users marks
a workload whose pods sign in to NATS as their own component and sign
Connected Machine control requests; nats-least-privilege marks one rendered
after every client reached that point (the shared login dropped, xkey and
signature enforcement on), so later upgrades keep it even mid-rollout.
nats-component-users needs the component logins and nats-control-keys the
callout xkey pair (opengeni.natsLeastPrivilegeMissingKeys), so pods rendered
without a key are never counted as able to use it.
nats-control-signing marks pods that hold the control signing key and so sign
every control request, whatever selfhosted.controlSignatures says; signature
enforcement waits for it (opengeni.controlSigningReady). Charts before it
stamped nats-control-keys for the signing key only when controlSignatures was
not false, so that mark proves no signing.
*/}}
{{- define "opengeni.natsComponentUsersAnnotation" -}}
{{- $missing := include "opengeni.natsLeastPrivilegeMissingKeys" . | fromJson -}}
{{- if and .Values.selfhosted.enabled (not $missing.signing) }}
opengeni.ai/nats-control-signing: "true"
{{- end }}
{{- if not $missing.components }}
opengeni.ai/nats-component-users: "true"
{{- if not $missing.control }}
opengeni.ai/nats-control-keys: "true"
{{- if eq (include "opengeni.natsLeastPrivilegeRunning" .) "true" }}
opengeni.ai/nats-least-privilege: "true"
{{- end }}
{{- end }}
{{- end }}
{{- end -}}

{{/* "true" when components sign in to the chart's NATS as their own users: once the component logins exist. */}}
{{- define "opengeni.natsComponentUsers" -}}
{{- if and .Values.nats.enabled .Values.nats.authCallout.enabled (not (include "opengeni.natsLeastPrivilegeMissingKeys" . | fromJson).components) -}}true{{- end -}}
{{- end -}}

{{/*
"true" when a live client Deployment's pod template annotations prove its pods
run NATS least privilege with the keys it needs, so it never steps back.
This chart stamps nats-least-privilege only beside nats-control-keys, once
those keys exist. Charts before nats-control-keys stamped it without looking
at the keys, and checked them only for the chart's own NATS, where the render
failed without them. On NATS a deployment runs itself, such pods may have run
without the control signing key, and so never signed. Their annotation proves
nothing until a render of this chart rewrites it.
Pass (dict "root" $ "annotations" <pod template annotations>).
*/}}
{{- define "opengeni.natsLeastPrivilegeAnnotated" -}}
{{- $annotations := .annotations | default dict -}}
{{- $values := .root.Values -}}
{{- if eq (toString (index $annotations "opengeni.ai/nats-least-privilege")) "true" -}}
{{- if or (eq (toString (index $annotations "opengeni.ai/nats-control-keys")) "true") (and $values.nats.enabled $values.nats.authCallout.enabled) -}}true{{- end -}}
{{- end -}}
{{- end -}}

{{/*
A nats-server publish or subscribe permission from a subject list. An empty
list denies everything: nats-server reads an empty allow list as no limit.
*/}}
{{- define "opengeni.natsSubjectPermission" -}}
{{- if . -}}
{ allow: {{ . | toRawJson }} }
{{- else -}}
{ deny: [">"] }
{{- end -}}
{{- end -}}

{{/*
The live NATS client Deployments (API, workers, artifact outbox dispatcher) as
a JSON list: "[]" on a fresh install and in offline renders (`helm template`,
Argo CD), where lookup returns nothing. This is the only lookup of the NATS
rollout phase, so chart tests can substitute it.
*/}}
{{- define "opengeni.natsLiveWorkloads" -}}
{{- $root := . -}}
{{- $found := list -}}
{{- range $suffix := list "api" "worker-control" "worker-turns" "artifact-outbox-dispatcher" -}}
{{- $live := lookup "apps/v1" "Deployment" $root.Release.Namespace (printf "%s-%s" (include "opengeni.fullname" $root) $suffix) -}}
{{- if $live -}}
{{- $found = append $found $live -}}
{{- end -}}
{{- end -}}
{{- $found | toJson -}}
{{- end -}}

{{/* opengeni.natsLiveWorkloads, looked up once per render. */}}
{{- define "opengeni.natsLiveWorkloadsOnce" -}}
{{- if not (hasKey . "opengeniNatsLiveWorkloads") -}}
{{- $_ := set . "opengeniNatsLiveWorkloads" (include "opengeni.natsLiveWorkloads" .) -}}
{{- end -}}
{{- .opengeniNatsLiveWorkloads -}}
{{- end -}}

{{/*
The live pods of the NATS client Deployments, terminating ones included, as a
JSON list of their names, annotations and phases: "[]" in offline renders.
Replica counts leave out terminating pods, which still hold their NATS login
while they drain. Chart tests substitute it.
*/}}
{{- define "opengeni.natsLivePods" -}}
{{- $root := . -}}
{{- $clients := list "api" "worker-control" "worker-turns" "artifact-outbox-dispatcher" -}}
{{- $found := list -}}
{{- range $pod := (lookup "v1" "Pod" .Release.Namespace "").items | default list -}}
{{- $labels := ($pod.metadata).labels | default dict -}}
{{- if and (eq (toString (index $labels "app.kubernetes.io/instance")) $root.Release.Name) (has (toString (index $labels "app.kubernetes.io/component")) $clients) -}}
{{- $found = append $found (dict "metadata" (dict "name" $pod.metadata.name "annotations" (($pod.metadata).annotations | default dict)) "status" (dict "phase" (($pod.status).phase | default ""))) -}}
{{- end -}}
{{- end -}}
{{- $found | toJson -}}
{{- end -}}

{{/* opengeni.natsLivePods, looked up once per render. */}}
{{- define "opengeni.natsLivePodsOnce" -}}
{{- if not (hasKey . "opengeniNatsLivePods") -}}
{{- $_ := set . "opengeniNatsLivePods" (include "opengeni.natsLivePods" .) -}}
{{- end -}}
{{- .opengeniNatsLivePods -}}
{{- end -}}

{{/*
"true" when no pod of a release before per-component NATS users can still be
running beside this one: a fresh install, or an upgrade where every live NATS
client Deployment carries the component-users and control-keys annotations
and has finished rolling out, with no pod of an older template left
(terminating ones included), or a Deployment was already rendered in this
state (opengeni.natsLeastPrivilegeAnnotated), so it never turns back off. Every such API pod
opens sealed auth-callout requests and no pod signs in with the shared login,
so turning xkey on and dropping the shared login are safe. Signature
enforcement also waits for every pod to sign (opengeni.controlSigningReady).
Never while a key it needs is missing (opengeni.natsLeastPrivilegeMissingKeys).
*/}}
{{- define "opengeni.natsLeastPrivilegeRunning" -}}
{{- $missing := include "opengeni.natsLeastPrivilegeMissingKeys" . | fromJson -}}
{{- if or $missing.components $missing.control -}}
{{- else if .Release.IsInstall -}}true
{{- else -}}
{{- $ready := true -}}
{{- $alreadyOn := false -}}
{{- range $workload := include "opengeni.natsLiveWorkloadsOnce" . | fromJsonArray -}}
{{- $annotations := (($workload.spec.template).metadata).annotations | default dict -}}
{{- $status := $workload.status | default dict -}}
{{- $generation := int (($workload.metadata).generation | default 0) -}}
{{- $observed := int ($status.observedGeneration | default 0) -}}
{{- $pods := int ($status.replicas | default 0) -}}
{{- $updated := int ($status.updatedReplicas | default 0) -}}
{{- $unavailable := int ($status.unavailableReplicas | default 0) -}}
{{- $rolledOut := not (or (lt $observed $generation) (ne $updated $pods) (gt $unavailable 0)) -}}
{{- $on := eq (include "opengeni.natsLeastPrivilegeAnnotated" (dict "root" $ "annotations" $annotations)) "true" -}}
{{- $users := eq (toString (index $annotations "opengeni.ai/nats-component-users")) "true" -}}
{{- $keys := eq (toString (index $annotations "opengeni.ai/nats-control-keys")) "true" -}}
{{- if $on -}}
{{- $alreadyOn = true -}}
{{- end -}}
{{- if not (and $users (or $on (and $keys $rolledOut))) -}}
{{- $ready = false -}}
{{- end -}}
{{- end -}}
{{- /* Looked up only when about to switch; never once switched, so it never steps back. Pods that have stopped (evicted, node shutdown) hold no NATS login. */ -}}
{{- if and $ready (not $alreadyOn) -}}
{{- range $pod := include "opengeni.natsLivePodsOnce" . | fromJsonArray -}}
{{- $annotations := ($pod.metadata).annotations | default dict -}}
{{- $stopped := has (toString (($pod.status).phase)) (list "Succeeded" "Failed") -}}
{{- if and (not $stopped) (not (and (eq (toString (index $annotations "opengeni.ai/nats-component-users")) "true") (eq (toString (index $annotations "opengeni.ai/nats-control-keys")) "true"))) -}}
{{- $ready = false -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if $ready -}}true{{- end -}}
{{- end -}}
{{- end -}}

{{/* "true" while nats-server keeps the shared login of earlier releases (nats.authCallout.legacyControlUser). */}}
{{- define "opengeni.natsLegacyControlUser" -}}
{{- $setting := toString .Values.nats.authCallout.legacyControlUser -}}
{{- if eq $setting "auto" -}}
{{- if ne (include "opengeni.natsLeastPrivilegeRunning" .) "true" -}}true{{- end -}}
{{- else if eq $setting "true" -}}true
{{- else if ne $setting "false" -}}
{{- fail (printf "nats.authCallout.legacyControlUser must be auto, true or false (got %s)" $setting) -}}
{{- end -}}
{{- end -}}

{{/* "true" when nats-server seals auth-callout requests (nats.authCallout.xkey). */}}
{{- define "opengeni.natsXkeyEnabled" -}}
{{- $setting := toString .Values.nats.authCallout.xkey -}}
{{- if eq $setting "auto" -}}
{{- include "opengeni.natsLeastPrivilegeRunning" . -}}
{{- else if eq $setting "true" -}}true
{{- else if ne $setting "false" -}}
{{- fail (printf "nats.authCallout.xkey must be auto, true or false (got %s)" $setting) -}}
{{- end -}}
{{- end -}}

{{/*
"true" when agents are handed the control verification key
(selfhosted.controlSignatures). auto: once NATS least privilege runs
(opengeni.natsLeastPrivilegeRunning) and every pod signs
(opengeni.controlSigningReady).
*/}}
{{- define "opengeni.controlSignaturesEnforced" -}}
{{- $setting := toString .Values.selfhosted.controlSignatures -}}
{{- if eq $setting "auto" -}}
{{- if and (eq (include "opengeni.natsLeastPrivilegeRunning" .) "true") (eq (include "opengeni.controlSigningReady" .) "true") -}}true{{- end -}}
{{- else if eq $setting "true" -}}true
{{- else if ne $setting "false" -}}
{{- fail (printf "selfhosted.controlSignatures must be auto, true or false (got %s)" $setting) -}}
{{- end -}}
{{- end -}}

{{/*
"true" when the live release's agents enforce signed control requests: its
ConfigMap says so. "" on a fresh install and in offline renders. The only
ConfigMap lookup of the NATS checks, so chart tests can substitute it.
*/}}
{{- define "opengeni.liveControlSignaturesEnforced" -}}
{{- $live := lookup "v1" "ConfigMap" .Release.Namespace (printf "%s-config" (include "opengeni.fullname" .)) -}}
{{- if eq (toString (index (($live | default dict).data | default dict) "OPENGENI_SELFHOSTED_CONTROL_SIGNATURES_ENFORCED")) "true" -}}true{{- end -}}
{{- end -}}

{{/*
"true" when the live release enforces signed control requests with pods that
hold the signing key, so it never steps back: its ConfigMap enforces, and a
client Deployment's pods carry nats-control-signing, or a least-privilege mark
that proves its keys (opengeni.natsLeastPrivilegeAnnotated): charts before
nats-control-signing stamped it only with the signing key whenever they
enforced. On NATS a deployment runs itself, charts before nats-control-keys
could enforce without the key; their pods never signed.
*/}}
{{- define "opengeni.controlSignaturesEnforcedLive" -}}
{{- $root := . -}}
{{- if not (hasKey $root "opengeniControlSignaturesEnforcedLive") -}}
{{- $proven := false -}}
{{- if eq (include "opengeni.liveControlSignaturesEnforced" $root) "true" -}}
{{- range $workload := include "opengeni.natsLiveWorkloadsOnce" $root | fromJsonArray -}}
{{- $annotations := (($workload.spec.template).metadata).annotations | default dict -}}
{{- $signing := eq (toString (index $annotations "opengeni.ai/nats-control-signing")) "true" -}}
{{- $marked := eq (include "opengeni.natsLeastPrivilegeAnnotated" (dict "root" $root "annotations" $annotations)) "true" -}}
{{- if or $signing $marked -}}
{{- $proven = true -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $_ := set $root "opengeniControlSignaturesEnforcedLive" (ternary "true" "" $proven) -}}
{{- end -}}
{{- $root.opengeniControlSignaturesEnforcedLive -}}
{{- end -}}

{{/*
"true" when every pod that sends control requests signs them, so agents may
refuse unsigned ones: the signing key exists, and this is a fresh install, the
live release already enforces with it (it never steps back,
opengeni.controlSignaturesEnforcedLive), or every live client Deployment
carries nats-control-signing and has finished rolling out, with no pod of an
older template left (terminating ones included). A key added to a running
release so takes two upgrades: one that rolls out pods holding it, and one
that enforces.
*/}}
{{- define "opengeni.controlSigningReady" -}}
{{- $missing := include "opengeni.natsLeastPrivilegeMissingKeys" . | fromJson -}}
{{- if $missing.signing -}}
{{- else if .Release.IsInstall -}}true
{{- else if eq (include "opengeni.controlSignaturesEnforcedLive" .) "true" -}}true
{{- else -}}
{{- $ready := true -}}
{{- range $workload := include "opengeni.natsLiveWorkloadsOnce" . | fromJsonArray -}}
{{- $annotations := (($workload.spec.template).metadata).annotations | default dict -}}
{{- $status := $workload.status | default dict -}}
{{- $generation := int (($workload.metadata).generation | default 0) -}}
{{- $observed := int ($status.observedGeneration | default 0) -}}
{{- $pods := int ($status.replicas | default 0) -}}
{{- $updated := int ($status.updatedReplicas | default 0) -}}
{{- $unavailable := int ($status.unavailableReplicas | default 0) -}}
{{- $rolledOut := not (or (lt $observed $generation) (ne $updated $pods) (gt $unavailable 0)) -}}
{{- if not (and $rolledOut (eq (toString (index $annotations "opengeni.ai/nats-control-signing")) "true")) -}}
{{- $ready = false -}}
{{- end -}}
{{- end -}}
{{- if $ready -}}
{{- range $pod := include "opengeni.natsLivePodsOnce" . | fromJsonArray -}}
{{- $annotations := ($pod.metadata).annotations | default dict -}}
{{- $stopped := has (toString (($pod.status).phase)) (list "Succeeded" "Failed") -}}
{{- if and (not $stopped) (ne (toString (index $annotations "opengeni.ai/nats-control-signing")) "true") -}}
{{- $ready = false -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if $ready -}}true{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Blanks the NATS secrets one component must not hold. The API and workers read
the whole runtime Secret through envFrom; an explicit env entry wins over it,
so each sees only its own NATS login (and only the API the callout keys).
Rendered only when the chart runs NATS with per-component users.
Pass (dict "root" . "component" "api"|"worker").
*/}}
{{- define "opengeni.natsSecretMask" -}}
{{- $root := .root -}}
{{- if and $root.Values.nats.enabled $root.Values.nats.authCallout.enabled -}}
{{- $names := list "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD" -}}
{{- if ne (include "opengeni.natsLegacyControlUser" $root) "true" -}}
{{- $names = append $names "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD" -}}
{{- end -}}
{{- if eq .component "api" -}}
{{- $names = append $names "OPENGENI_NATS_WORKER_PASSWORD" -}}
{{- else -}}
{{- $names = concat $names (list "OPENGENI_NATS_API_PASSWORD" "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD" "OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED" "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED") -}}
{{- end -}}
{{- range $name := $names }}
- name: {{ $name }}
  value: ""
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
One key of a live Secret or ConfigMap, decoded, as JSON: {"found":true,"value":"..."}
when the object and key exist, {"found":false} otherwise. "exists" says whether
the object itself was found: false when it doesn't exist and in offline renders
(`helm template`, client dry runs), where nothing can be read. Pass (dict "root" $ "kind" "Secret"|"ConfigMap"
"name" <name> "key" <key>). The only lookup of the retired sandbox backend guard,
so chart tests can substitute it.
*/}}
{{- define "opengeni.liveObjectKey" -}}
{{- $object := lookup "v1" .kind .root.Release.Namespace .name | default dict -}}
{{- $data := $object.data | default dict -}}
{{- if hasKey $data .key -}}
{{- $value := index $data .key | toString -}}
{{- dict "found" true "exists" true "value" (ternary ($value | b64dec) $value (eq .kind "Secret")) | toJson -}}
{{- else -}}
{{- dict "found" false "exists" (not (empty $object)) | toJson -}}
{{- end -}}
{{- end -}}

{{/*
The names of a live Secret's keys that hold a value, as a JSON list: "[]" when
it does not exist yet and in offline renders. Pass (dict "root" $ "name" <Secret>).
The only Secret lookup of the NATS key checks, so chart tests can substitute it.
*/}}
{{- define "opengeni.liveSecretKeys" -}}
{{- $secret := lookup "v1" "Secret" .root.Release.Namespace .name -}}
{{- $present := list -}}
{{- range $key, $value := (($secret | default dict).data | default dict) -}}
{{- if $value -}}
{{- $present = append $present $key -}}
{{- end -}}
{{- end -}}
{{- $present | sortAlpha | toJson -}}
{{- end -}}

{{/* opengeni.liveSecretKeys, looked up once per Secret and render. */}}
{{- define "opengeni.liveSecretKeysOnce" -}}
{{- if not (hasKey .root "opengeniLiveSecretKeys") -}}
{{- $_ := set .root "opengeniLiveSecretKeys" dict -}}
{{- end -}}
{{- $cache := .root.opengeniLiveSecretKeys -}}
{{- if not (hasKey $cache .name) -}}
{{- $_ := set $cache .name (include "opengeni.liveSecretKeys" .) -}}
{{- end -}}
{{- index $cache .name -}}
{{- end -}}

{{/*
The keys NATS least privilege needs that the live Secrets lack, as JSON:
- components: the component logins (the chart's NATS), and the artifact outbox
  dispatcher's own copy of its password when it reads it from another Secret
  or key. Without them components keep the shared login of earlier releases.
- control: the callout xkey pair (the chart's NATS, unless
  nats.authCallout.xkey is false). Without them least privilege stops before
  its second step (opengeni.natsLeastPrivilegeRunning).
- signing: the control signing key (selfhosted), whatever
  selfhosted.controlSignatures says. Without it the API and workers send
  unsigned control requests and agents are never told to refuse them
  (opengeni.controlSigningReady); it holds nothing else back.
Both are empty when the chart adds missing keys itself (generatedSecrets) and
before the runtime Secret exists. Offline renders (helm template, Argo CD) see
no Secret, so the keys must exist first there (docs/deployment.md).

A chart upgrade must never require a key an existing deployment lacks
(test/runtime-secret-upgrade.test.ts).
*/}}
{{- define "opengeni.natsLeastPrivilegeMissingKeys" -}}
{{- $components := list -}}
{{- $control := list -}}
{{- $signing := list -}}
{{- $runtime := include "opengeni.secretName" . -}}
{{- $generated := and .Values.generatedSecrets.enabled (not (or .Values.secret.create .Values.externalSecret.enabled)) -}}
{{- $present := include "opengeni.liveSecretKeysOnce" (dict "root" . "name" $runtime) | fromJsonArray -}}
{{- if and (not $generated) $present -}}
{{- if and .Values.nats.enabled .Values.nats.authCallout.enabled -}}
{{- range $key := list "OPENGENI_NATS_API_PASSWORD" "OPENGENI_NATS_WORKER_PASSWORD" "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD" -}}
{{- if not (has $key $present) -}}
{{- $components = append $components $key -}}
{{- end -}}
{{- end -}}
{{- $dispatcher := .Values.artifactOutboxDispatcher -}}
{{- if $dispatcher.enabled -}}
{{- $secret := default $runtime $dispatcher.credentialsSecret -}}
{{- $key := $dispatcher.natsPasswordSecretKey | default "" -}}
{{- if and $key (or (ne $secret $runtime) (ne $key "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD")) -}}
{{- if not (has $key (include "opengeni.liveSecretKeysOnce" (dict "root" $ "name" $secret) | fromJsonArray)) -}}
{{- $components = append $components (printf "%s (in Secret %s)" $key $secret) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if ne (toString .Values.nats.authCallout.xkey) "false" -}}
{{- range $key := list "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED" "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY" -}}
{{- if not (has $key $present) -}}
{{- $control = append $control $key -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if and .Values.selfhosted.enabled (not (has "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY" $present)) -}}
{{- $signing = append $signing "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY" -}}
{{- end -}}
{{- end -}}
{{- dict "components" $components "control" $control "signing" $signing | toJson -}}
{{- end -}}

{{/*
Fails the render, naming the keys, when a missing least-privilege key can't be
waited out: a fresh install (no earlier release to stay compatible with), a
release whose pods already use what the key enables (it never steps back: the
signing key only once agents enforce signatures with it), an explicit setting
that asks for it, or the chart's NATS without the shared login to keep running
on. Otherwise the release keeps running as before and NOTES.txt names the
missing keys. The signing key is never needed while selfhosted.controlSignatures
is false.
*/}}
{{- define "opengeni.natsLeastPrivilegeSecretCheck" -}}
{{- $missing := include "opengeni.natsLeastPrivilegeMissingKeys" . | fromJson -}}
{{- $signingMissing := list -}}
{{- if ne (toString .Values.selfhosted.controlSignatures) "false" -}}
{{- $signingMissing = $missing.signing -}}
{{- end -}}
{{- $held := concat $missing.components $missing.control -}}
{{- $all := concat $held $signingMissing -}}
{{- if $all -}}
{{- $chartNats := and .Values.nats.enabled .Values.nats.authCallout.enabled -}}
{{- $usersLive := false -}}
{{- $onLive := false -}}
{{- range $workload := include "opengeni.natsLiveWorkloadsOnce" . | fromJsonArray -}}
{{- $annotations := (($workload.spec.template).metadata).annotations | default dict -}}
{{- if eq (toString (index $annotations "opengeni.ai/nats-component-users")) "true" -}}
{{- $usersLive = true -}}
{{- end -}}
{{- if eq (include "opengeni.natsLeastPrivilegeAnnotated" (dict "root" $ "annotations" $annotations)) "true" -}}
{{- $onLive = true -}}
{{- end -}}
{{- end -}}
{{- $xkeyMissing := $missing.control -}}
{{- $signingLive := false -}}
{{- if and $signingMissing (eq (include "opengeni.controlSignaturesEnforcedLive" .) "true") -}}
{{- $signingLive = true -}}
{{- end -}}
{{- $present := include "opengeni.liveSecretKeysOnce" (dict "root" . "name" (include "opengeni.secretName" .)) | fromJsonArray -}}
{{- $need := list -}}
{{- $reason := "" -}}
{{- if .Release.IsInstall -}}
{{- $need = $all -}}
{{- $reason = "a fresh install has no earlier release to keep working" -}}
{{- else if and $onLive $held -}}
{{- $need = $held -}}
{{- if $signingLive -}}
{{- $need = concat $held $signingMissing -}}
{{- end -}}
{{- $reason = "this release already runs with NATS least privilege and never steps back" -}}
{{- else if $signingLive -}}
{{- $need = $signingMissing -}}
{{- $reason = "this release's agents already refuse unsigned control requests and it never steps back" -}}
{{- else if and $missing.components $usersLive -}}
{{- $need = $missing.components -}}
{{- $reason = "its pods already sign in to NATS as their own component users and never step back" -}}
{{- else if and $chartNats $missing.components (eq (toString .Values.nats.authCallout.legacyControlUser) "false") -}}
{{- $need = $missing.components -}}
{{- $reason = "nats.authCallout.legacyControlUser is false" -}}
{{- else if and $chartNats $missing.components (not (has .Values.nats.authCallout.controlPasswordSecretKey $present)) -}}
{{- $need = $missing.components -}}
{{- $reason = printf "it has no %s (the shared login of earlier releases) to keep running on either" .Values.nats.authCallout.controlPasswordSecretKey -}}
{{- else if and $xkeyMissing (eq (toString .Values.nats.authCallout.xkey) "true") -}}
{{- $need = $xkeyMissing -}}
{{- $reason = "nats.authCallout.xkey is true" -}}
{{- else if and $signingMissing (eq (toString .Values.selfhosted.controlSignatures) "true") -}}
{{- $need = $signingMissing -}}
{{- $reason = "selfhosted.controlSignatures is true" -}}
{{- end -}}
{{- if $reason -}}
{{- fail (printf "Secret %s has no %s, and %s. Add these keys (docs/deployment.md, NATS least privilege), or enable generatedSecrets to have them added." (include "opengeni.secretName" .) (join ", " $need) $reason) -}}
{{- end -}}
{{- end -}}
{{- end -}}
