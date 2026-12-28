import { readPhoneAppContext } from "./phone-app-context";

export const phoneAppContext = typeof window !== "undefined" && readPhoneAppContext(window);
