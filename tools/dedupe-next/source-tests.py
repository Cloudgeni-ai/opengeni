# Points the two tests that read route source at the shared helpers' names; what they check stays the same.
def sub(p,a,b):
    s=open(p).read(); assert s.count(a)==1,(p,s.count(a)); open(p,'w').write(s.replace(a,b))
sub('apps/api/test/browser-session-routes.test.ts','"isMissingLinkedComputerControllerSession(error)"','"isMissingComputerControllerSession(error)"')
sub('apps/api/test/interaction-resource-routes.test.ts','''    expect(route).toContain(
      'authorizeSession(deps, grant, approvalTarget.sessionId, "session.approval.write")',
    );
''','''    expect(route).toMatch(
      /await authorizeSourceSession\\(\\s*deps,\\s*grant,\\s*approvalTarget\\.sessionId,\\s*"session\\.approval\\.write",?\\s*\\)/,
    );
''')
