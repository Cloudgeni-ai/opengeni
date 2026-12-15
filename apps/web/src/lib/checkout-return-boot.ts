// Must evaluate before ./console-host-boot and ./App rewrite the address: a
// checkout return (credits, a plan or a verified card) is confirmed once the
// app is ready, even when a host redirect, the /billing redirect or an
// unfinished setup step drops its keys first.
import { rememberCardVerificationReturn } from "@opengeni/react/app/lib/card-verification-return";
import { rememberCheckoutPageReturn } from "@opengeni/react/app/lib/credit-checkout";

if (typeof window !== "undefined") {
  rememberCheckoutPageReturn(window.location.search);
  rememberCardVerificationReturn(window.location.search);
}
