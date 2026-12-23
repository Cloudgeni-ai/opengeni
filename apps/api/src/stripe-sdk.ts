// The Stripe SDK. Load it only through ./stripe-sdk-loader, never with a static
// value import: an install without billing should not pay its memory at start.
export { default } from "stripe";
