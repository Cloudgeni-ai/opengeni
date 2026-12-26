type GoBackTo = { type: "GO_BACK"; target: string };

/** A page's own navigation: what it dispatches comes from that page. */
export type PageNavigation = {
  dispatch: (action: (pages: { key: string }) => GoBackTo) => void;
};

/**
 * Closes this page and no other, whatever has come on top of it and however often
 * it is pressed. Without a target it is the page in front that goes.
 */
export function closePage(navigation: PageNavigation): void {
  navigation.dispatch(({ key }) => ({ type: "GO_BACK", target: key }));
}
