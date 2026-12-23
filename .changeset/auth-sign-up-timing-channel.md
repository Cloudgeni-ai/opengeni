---
"@opengeni/api-router": patch
---

Email sign-up no longer reveals through its response time whether an address already has an account, verified or not, when email verification is required. Every sign-up that passes the address-independent refusals gets the same "check your email" answer, naming the address, before the address is looked up; creating the account, replacing an unverified account's password and sending the verification email run in the background after the answer, under the same 1,000-in-flight limit (503 `EMAIL_REQUESTS_BUSY`) as password reset and verification resend. Status codes and bodies are unchanged, except that a sign-up refused by Heedeo in `enforce` mode now gets that same answer and no email. Background sign-ups count in `opengeni_managed_auth_deferred_email_requests_total` with `endpoint="sign_up_email"`.
