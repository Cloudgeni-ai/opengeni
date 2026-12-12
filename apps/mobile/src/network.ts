import type { NativeNetworkAdapter } from "@opengeni/react-native";
import * as Network from "expo-network";

/**
 * The phone's connection from the system: messages written without one go
 * the moment it is back. A connection the system knows cannot reach the
 * internet counts as none.
 */
export const expoNetworkAdapter: NativeNetworkAdapter = {
  subscribe(listener) {
    const subscription = Network.addNetworkStateListener((state) => {
      listener(state.isConnected === true && state.isInternetReachable !== false);
    });
    return () => subscription.remove();
  },
};
