import { setStringAsync } from "expo-clipboard";

export const nativeMessageCopy = (text: string) => {
  void setStringAsync(text).catch(() => undefined);
};
