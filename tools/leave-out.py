import re
def sub(f,a,b):
    t=open(f).read(); assert t.count(a)==1,(f,t.count(a)); open(f,"w").write(t.replace(a,b))
# names the left-out files still import from their old place
open("packages/runtime/src/sandbox-setup/shell-quote.ts","w").write('export { shellQuote } from "@opengeni/contracts/values";\n')
sub("packages/tool-gateway/src/canonical-json.ts",'import { compareCodeUnits } from "@opengeni/contracts/values";\n','import { compareCodeUnits } from "@opengeni/contracts/values";\n\nexport { compareCodeUnits as compareCanonicalStrings };\n')
sub("packages/sdk/src/chat/fold.ts",'import { recordOrEmpty } from "@opengeni/contracts/values";\n','import { recordOrEmpty } from "@opengeni/contracts/values";\n\nexport { recordOrEmpty as asRecord };\n')
# the module list of the session-only entry: the two shared leaves are counted on their own
f="packages/react/test/session-entry.test.ts"
sub(f,'''    const reactSources = [...transformed].filter((id) => id.includes("/packages/react/src/"));
''','''    // Two small helpers without imports: the tab's session storage, or null
    // where it is blocked, and two-digit numbers for times and durations.
    const isSharedLeaf = (id: string) => /\\/src\\/lib\\/(?:browser-storage|two-digits)\\.ts$/.test(id);
    const allReactSources = [...transformed].filter((id) => id.includes("/packages/react/src/"));
    expect(allReactSources.filter(isSharedLeaf)).toHaveLength(2);
    const reactSources = allReactSources.filter((id) => !isSharedLeaf(id));
''')
# the start page's chunk of leaf modules, away from the lines the batch changed
import subprocess
new=subprocess.check_output(["git","show","helpers-final:apps/web/vite.config.ts"],text=True)
i=new.index("            {\n              // Small modules without imports that every page loads."); j=new.index("            },\n",i)+len("            },\n"); block=new[i:j]
sub("apps/web/vite.config.ts",'            {\n              // The chat route reads chat-list display helpers.',block+'            {\n              // The chat route reads chat-list display helpers.')
sub("packages/contracts/src/sessions/index.ts",'  resourceIdentityKey,\n} from "./resource-merging";\n','  resourceIdentityKey,\n} from "./resource-merging";\nexport { stableJson } from "../values";\n')
c=".changeset/shared-helpers.md"
sub(c," `stableJson` keeps its name.","")
