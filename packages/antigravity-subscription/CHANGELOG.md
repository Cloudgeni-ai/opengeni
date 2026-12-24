# @opengeni/antigravity-subscription

## 6.61.1

## 6.61.0

## 6.60.0

## 6.59.1

## 6.59.0

## 6.58.0

## 6.57.0

### Minor Changes

- 90509d5: Add a default-off personal Google Antigravity subscription adapter for managed deployments. Sign-in uses the OAuth client of Google's Antigravity CLI (the deployment supplies its id, secret and redirect) and the person pastes back the code Google shows; every request is then written the way that CLI writes it. Opengeni owns Gemini tool calls and history. A missing grant or model never routes the request to a paid Gemini API.
