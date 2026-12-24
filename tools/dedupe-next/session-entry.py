import re
p='packages/react/test/session-entry.test.ts'; s=open(p).read()
add='''    // The tab's session storage, or null where it is blocked (no imports).
    expect(reactSources.some((id) => id.endsWith("/src/lib/browser-storage.ts"))).toBe(true);
    // Two-digit numbers for times and durations (no imports).
    expect(reactSources.some((id) => id.endsWith("/src/lib/two-digits.ts"))).toBe(true);
'''
s,k=re.subn(r'    expect\(reactSources\.length\)\.toBe\((\d+)\);\n',lambda m:add+f'    expect(reactSources.length).toBe({int(m[1])+2});\n',s); assert k==1
open(p,'w').write(s)
