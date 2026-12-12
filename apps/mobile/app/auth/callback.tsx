import { router, useFocusEffect } from "expo-router";
import { useCallback } from "react";

/**
 * `opengeni://auth/callback` is the sign-in browser's return address. The
 * sign-in flow reads the code from the browser result; on Android the system
 * also delivers the link to the router, which simply goes back to where the
 * sign-in began: the sign-in sheet stays on top, so its progress, its errors
 * and its Cancel stay in view (and it alone closes itself). Home when there
 * is nowhere to go back to.
 */
export default function AuthCallback() {
  // Once navigation is ready (as Redirect waits), so a cold start by this
  // link goes back to Home rather than stacking a second one.
  useFocusEffect(
    useCallback(() => {
      if (router.canGoBack()) router.back();
      else router.replace("/");
    }, []),
  );
  return null;
}
