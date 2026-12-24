import sys,os
root=sys.argv[1]
def edit(f,pairs):
  p=os.path.join(root,f); s=open(p).read()
  for a,b in pairs:
    assert a in s,(f,a[:60]); s=s.replace(a,b,1)
  open(p,'w').write(s)
edit('packages/db/test/subscription-core-failover-postgres.test.ts',[('const { commitBinding, readAttemptFence } = await import("../src/subscription-core/failover");','const { commitBinding } = await import("../src/subscription-core/failover");\n    const { readAttemptFence } = await import("../src/subscription-core/turns");')])
p=os.path.join(root,'packages/artifact-tool/src/runtime.ts'); s=open(p).read()
i=min(x for x in (s.find('export type ArtifactRuntimeErrorCode ='),s.find('type ArtifactRuntimeErrorCode =')) if x>=0); j=s.index('export function resolveArtifactRuntimeTarget('); block=s[i:j]
s=s[:i]+s[j:]; s=s.replace('import { incompatible, invalid } from "./runtime-errors";','import { ArtifactRuntimeError, incompatible, invalid } from "./runtime-errors";',1).rstrip()+'\n\nexport { ArtifactRuntimeError };\n'+'export type { ArtifactRuntimeErrorCode } from "./runtime-errors";\n'; open(p,'w').write(s)
p=os.path.join(root,'packages/artifact-tool/src/runtime-errors.ts'); s=open(p).read(); s=s.replace('import { ArtifactRuntimeError } from "./runtime";\n\n',''); open(p,'w').write((block if block.startswith('export type') else 'export '+block)+s)

# published name that now comes from contracts
p=os.path.join(root,'packages/sdk/src/recordings.ts'); s=open(p).read(); a='export * from "./recordings/images";\n'; assert a in s; open(p,'w').write(s.replace(a,a+'export { sha256Hex } from "@opengeni/contracts/values";\n',1))

# image constants
import re
IB='@opengeni/contracts/image-bytes'
def need(f,names,drop):
  p=os.path.join(root,f); s=open(p).read()
  for d in drop:
    m=re.search(r'^(?:export )?const '+d+r' = (?:[^\n]*;\n|[\s\S]*?\n[})\]]+;\n)\n*',s,re.M); assert m,(f,d); s=s[:m.start()]+s[m.end():]
  s=s.replace('JPEG_SOF_MARKERS.has(','isJpegStartOfFrame(')
  m=re.search(r'import \{([^}]*)\} from "'+IB+'";',s); have=[x.strip() for x in m.group(1).split(',') if x.strip()] if m else []
  line='import { '+', '.join(sorted(set(have)|set(names),key=str.lower))+' } from "'+IB+'";'
  s=s[:m.start()]+line+s[m.end():] if m else line+'\n'+s
  open(p,'w').write(s)
P=['PNG_ALLOWED_CRITICAL_CHUNKS','PNG_MAX_CHUNKS','PNG_SIGNATURE']
need('packages/runtime/src/view-image-validation.ts',P+['isJpegStartOfFrame'],P+['JPEG_SOF_MARKERS','CRC32_TABLE'])
need('apps/worker/src/activities/retained-screenshots/image-formats.ts',['isJpegStartOfFrame'],P+['JPEG_SOF_MARKERS','CRC32_TABLE'])
p=os.path.join(root,'apps/worker/src/activities/retained-screenshots/validation.ts'); s=open(p).read()
for n in P: s=re.sub(r'^  '+n+r',\n','',s,count=1,flags=re.M)
open(p,'w').write(s); need('apps/worker/src/activities/retained-screenshots/validation.ts',P,[])

# the api file is empty now; the two helpers stay private in core
p=os.path.join(root,'apps/api/src/observability.ts'); t=open(p).read()
import re as _r
assert not _r.search(r'^(?:export )?(?:async )?(?:function|const|class) ',t,_r.M),t[:400]
os.remove(p)
edit('packages/core/src/application/event-bus-observability.ts',[('export function eventAttributes(','function eventAttributes('),('export function eventAttributeValue(','function eventAttributeValue(')])
p=os.path.join(root,'packages/core/src/index.ts'); s=open(p).read(); s=re.sub(r'(export \{[^}]*\} from "\./application/event-bus-observability";)',lambda m: re.sub(r'\beventAttribute(?:Value|s),?\s*','',m[1]),s); open(p,'w').write(s)
edit('apps/api/test/browser-session-routes.test.ts',[('expect(binding).toContain("sameInteractionPlacement")','expect(binding).toContain("interactionPlacementsEqual")')])
edit('apps/api/test/computer-session-routes.test.ts',[('toContain("isAbort(error)")','toContain("isAbortError(error)")')])
