# @opengeni/interaction

## 6.61.1

### Patch Changes

- @opengeni/contracts@6.61.1

## 6.61.0

### Minor Changes

- 6058c5a: Desktop control runs on CUA Driver 0.81.1 on macOS, Linux and Windows. The worker is built from upstream `cua-driver-rs-v0.81.1` merged with the fork's own changes, the SDK is `@trycua/cua-driver` 0.81.1, and the three platform tool catalogs are regenerated from that worker. A Linux host missing `libXtst.so.6`, which the 0.81 SDK now needs, is told to install `libxtst6`.

  A file or folder in the column view of a macOS Open or Save panel (or Finder) can now be selected without opening it: its name offers `select` when its nearest listed ancestor is the column's list, and the driver selects it through that list only for a click on the item, reporting it done only when the list's selected children show it. After a press that failed, only the pressed item itself can be selected, never the row around a button, and when the nearest list refuses an item nothing further up is selected instead. macOS window listings keep floating panels (inspectors, palettes) beside normal windows and modal panels, and a press whose window closes counts as done only when the press reached the app.

  The screen-sharing indicator macOS attaches to a captured app's window is no longer a computer target or the front window; native `list_windows` calls still return it.

  CUA can confirm a written value by the field reading it back while reporting that the app did not take it (`committed: "not_committed"`) or that nothing else shows it did (`"unproven"`, as for every value written into web content). A `set_value` CUA reports so now ends with its outcome unknown and an error saying the app did not keep the value, or that nothing shows it did, with the reading taken after it (of the window it opened, if any), so its receipt keeps that for good: a retried or replayed batch, a lost reply or a restarted controller never reads such a write as done and runs on to submit it. A batch run as one operation sends each action that sets a value before the next action, pausing without reading the window (so later steps keep their tokens), and stops at the first such write: that action's outcome is unknown, the actions before it completed and none after it ran, whether a press, another fill or nothing follows. When it is the batch's last action, the reading after the batch is checked first, so a field that does not show the value says so. Typed text CUA reports so still completes, since many fields take typed text only when the edit ends with Tab or Return: the computer action receipt has an optional `valueCommit` for it (returned to callers that pass `receiptValueCommit=1`), and the model is told to check what the app shows before typing it again.

### Patch Changes

- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [6058c5a]
- Updated dependencies [e0a076c]
  - @opengeni/contracts@6.61.0

## 6.60.0

### Patch Changes

- Updated dependencies [cb0301b]
- Updated dependencies [fce46ac]
- Updated dependencies [2d6cc67]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0

## 6.59.1

### Patch Changes

- @opengeni/contracts@6.59.1

## 6.59.0

### Patch Changes

- Updated dependencies [95fbc4a]
  - @opengeni/contracts@6.59.0

## 6.58.0

### Patch Changes

- Updated dependencies [fb22da1]
- Updated dependencies [41fcff4]
- Updated dependencies [412fd9f]
  - @opengeni/contracts@6.58.0

## 6.57.0

### Patch Changes

- Updated dependencies [7c35d1a]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [ee2dcc8]
- Updated dependencies [f7f24ea]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [06e2474]
- Updated dependencies [944b52e]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [308f03b]
- Updated dependencies [1f3dab6]
- Updated dependencies [65b1206]
- Updated dependencies [ee9a6ad]
- Updated dependencies [bfb4eda]
- Updated dependencies [d4f4399]
- Updated dependencies [66b65b5]
- Updated dependencies [744c41e]
- Updated dependencies [e62d8a7]
- Updated dependencies [4e641c5]
- Updated dependencies [72e26b4]
- Updated dependencies [aeebe5f]
- Updated dependencies [f051e3b]
- Updated dependencies [3cd6382]
- Updated dependencies [7a5d1be]
  - @opengeni/contracts@6.57.0

## 6.56.1

### Patch Changes

- @opengeni/contracts@6.56.1

## 6.56.0

### Patch Changes

- @opengeni/contracts@6.56.0

## 6.55.1

### Patch Changes

- Updated dependencies [4303499]
- Updated dependencies [f9b4ca2]
  - @opengeni/contracts@6.55.1

## 6.55.0

### Patch Changes

- Updated dependencies [daead38]
  - @opengeni/contracts@6.55.0

## 6.54.0

### Patch Changes

- Updated dependencies [e93f90b]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
  - @opengeni/contracts@6.54.0

## 6.53.1

### Patch Changes

- @opengeni/contracts@6.53.1

## 6.53.0

### Patch Changes

- Updated dependencies [202ba39]
- Updated dependencies [a1bc39f]
- Updated dependencies [2b9baf6]
- Updated dependencies [48de3a3]
  - @opengeni/contracts@6.53.0

## 6.52.0

### Patch Changes

- Updated dependencies [79ae8ba]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [626b967]
  - @opengeni/contracts@6.52.0

## 6.51.1

### Patch Changes

- @opengeni/contracts@6.51.1

## 6.51.0

### Patch Changes

- Updated dependencies [68d6d49]
  - @opengeni/contracts@6.51.0

## 6.50.0

### Patch Changes

- Updated dependencies [44f6a85]
- Updated dependencies [b5cf9bd]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0

## 6.49.0

### Patch Changes

- Updated dependencies [b628998]
- Updated dependencies [2e865cf]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [290c776]
  - @opengeni/contracts@6.49.0

## 6.48.0

### Patch Changes

- Updated dependencies [0c0b9a0]
- Updated dependencies [5c2a4cc]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [92930e6]
- Updated dependencies [66a28db]
- Updated dependencies [5d37061]
- Updated dependencies [17e669e]
- Updated dependencies [845d1f0]
- Updated dependencies [57b4c48]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [b5244bb]
- Updated dependencies [9c839d3]
- Updated dependencies [580f8b7]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [9737669]
- Updated dependencies [8397eb4]
- Updated dependencies [3b66823]
- Updated dependencies [b68265e]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [b623a30]
- Updated dependencies [3d4986c]
  - @opengeni/contracts@6.48.0

## 6.47.0

### Patch Changes

- Updated dependencies [bb9580e]
  - @opengeni/contracts@6.47.0

## 6.46.1

### Patch Changes

- Updated dependencies [a33cfa9]
  - @opengeni/contracts@6.46.1

## 6.46.0

### Patch Changes

- Updated dependencies [6e8b232]
- Updated dependencies [9b610ba]
- Updated dependencies [3b5a4e9]
- Updated dependencies [6bd83aa]
- Updated dependencies [d3122ae]
- Updated dependencies [163a701]
- Updated dependencies [03f8484]
- Updated dependencies [1ebd49e]
- Updated dependencies [ab466be]
- Updated dependencies [12bfd00]
- Updated dependencies [641c896]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [1cb7489]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [11788d3]
- Updated dependencies [e18c080]
- Updated dependencies [9b610ba]
  - @opengeni/contracts@6.46.0

## 6.45.1

### Patch Changes

- Updated dependencies [56810e5]
  - @opengeni/contracts@6.45.1

## 6.45.0

### Patch Changes

- Updated dependencies [f62bc67]
  - @opengeni/contracts@6.45.0

## 6.44.0

### Patch Changes

- Updated dependencies [639ec54]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [da4e39d]
- Updated dependencies [0a255a8]
- Updated dependencies [8d995e6]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [e2ede0b]
  - @opengeni/contracts@6.44.0

## 6.43.0

### Patch Changes

- Updated dependencies [bc56bf0]
- Updated dependencies [240a57e]
- Updated dependencies [2d054b6]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [78df5ae]
- Updated dependencies [1450728]
- Updated dependencies [214dec3]
- Updated dependencies [047fd2a]
  - @opengeni/contracts@6.43.0

## 6.42.1

### Patch Changes

- @opengeni/contracts@6.42.1

## 6.42.0

### Patch Changes

- Updated dependencies [9d0896d]
- Updated dependencies [bf87544]
- Updated dependencies [cd461f0]
- Updated dependencies [27ba8d2]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [3ace70b]
- Updated dependencies [b7064b0]
- Updated dependencies [ebca2a8]
  - @opengeni/contracts@6.42.0

## 6.41.0

### Patch Changes

- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/contracts@6.41.0

## 6.40.0

### Patch Changes

- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/contracts@6.40.0

## 6.39.0

### Patch Changes

- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [9012657]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0

## 6.38.0

### Patch Changes

- Updated dependencies [f1289fa]
- Updated dependencies [f9b646c]
- Updated dependencies [5b2cd0d]
- Updated dependencies [b193d0c]
- Updated dependencies [bfe5398]
- Updated dependencies [b902e4e]
  - @opengeni/contracts@6.38.0

## 6.37.3

### Patch Changes

- Updated dependencies [556abe5]
  - @opengeni/contracts@6.37.3

## 6.37.2

### Patch Changes

- Updated dependencies [c78d62c]
  - @opengeni/contracts@6.37.2

## 6.37.1

### Patch Changes

- @opengeni/contracts@6.37.1

## 6.37.0

### Patch Changes

- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [9f7efdb]
- Updated dependencies [a0b9135]
  - @opengeni/contracts@6.37.0

## 6.36.0

### Patch Changes

- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [4e1a07f]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [b7b28cf]
- Updated dependencies [684587a]
  - @opengeni/contracts@6.36.0

## 6.35.0

### Patch Changes

- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [8bf1ec2]
  - @opengeni/contracts@6.35.0

## 6.34.0

### Patch Changes

- Updated dependencies [9a84b63]
- Updated dependencies [e292b4a]
  - @opengeni/contracts@6.34.0

## 6.33.0

### Patch Changes

- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [a204fd7]
  - @opengeni/contracts@6.33.0

## 6.32.0

### Patch Changes

- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [01663b4]
  - @opengeni/contracts@6.32.0

## 6.31.1

### Patch Changes

- @opengeni/contracts@6.31.1

## 6.31.0

### Patch Changes

- Updated dependencies [c2fe398]
- Updated dependencies [9ecc26c]
- Updated dependencies [047b487]
- Updated dependencies [cafa73f]
- Updated dependencies [890c910]
- Updated dependencies [1f5ea5b]
- Updated dependencies [993bd7b]
- Updated dependencies [443b97b]
- Updated dependencies [46d677b]
  - @opengeni/contracts@6.31.0

## 6.30.1

### Patch Changes

- @opengeni/contracts@6.30.1

## 6.30.0

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/contracts@6.30.0

## 6.29.2

### Patch Changes

- @opengeni/contracts@6.29.2

## 6.29.1

### Patch Changes

- Updated dependencies [5b05b73]
- Updated dependencies [b23ec3f]
- Updated dependencies [825e714]
  - @opengeni/contracts@6.29.1

## 6.29.0

### Patch Changes

- @opengeni/contracts@6.29.0

## 6.28.0

### Patch Changes

- Updated dependencies [d5cadac]
- Updated dependencies [515bc72]
  - @opengeni/contracts@6.28.0

## 6.27.1

### Patch Changes

- Updated dependencies [02804ec]
  - @opengeni/contracts@6.27.1

## 6.27.0

### Patch Changes

- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
  - @opengeni/contracts@6.27.0

## 6.26.0

### Patch Changes

- Updated dependencies [6d7ea1e]
- Updated dependencies [8fae328]
  - @opengeni/contracts@6.26.0

## 6.25.0

### Patch Changes

- Updated dependencies [e126cb5]
- Updated dependencies [61abc98]
- Updated dependencies [81570f9]
- Updated dependencies [f99f940]
- Updated dependencies [f99f940]
- Updated dependencies [bfd2970]
  - @opengeni/contracts@6.25.0

## 6.24.1

### Patch Changes

- Updated dependencies [5fd2c21]
  - @opengeni/contracts@6.24.1

## 6.24.0

### Patch Changes

- Updated dependencies [c0248a5]
  - @opengeni/contracts@6.24.0

## 6.23.0

### Patch Changes

- Updated dependencies [c0089e1]
- Updated dependencies [9dd96b0]
- Updated dependencies [adc2409]
- Updated dependencies [f6a7c28]
  - @opengeni/contracts@6.23.0

## 6.22.0

### Patch Changes

- Updated dependencies [d50092b]
  - @opengeni/contracts@6.22.0

## 6.21.0

### Patch Changes

- Updated dependencies [7d0d52b]
- Updated dependencies [ef4c334]
- Updated dependencies [ce864c0]
- Updated dependencies [6ac2cd4]
  - @opengeni/contracts@6.21.0

## 6.20.1

### Patch Changes

- @opengeni/contracts@6.20.1

## 6.20.0

### Patch Changes

- Updated dependencies [ae3972e]
- Updated dependencies [e37485b]
- Updated dependencies [9c17a87]
  - @opengeni/contracts@6.20.0

## 6.19.0

### Patch Changes

- Updated dependencies [a85adef]
  - @opengeni/contracts@6.19.0

## 6.18.0

### Patch Changes

- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [3105a8b]
- Updated dependencies [a16189c]
- Updated dependencies [89cf4ba]
  - @opengeni/contracts@6.18.0

## 6.17.0

### Patch Changes

- Updated dependencies [8073ab6]
- Updated dependencies [43aa19d]
- Updated dependencies [b1b69fc]
- Updated dependencies [deccb54]
- Updated dependencies [668c5ed]
- Updated dependencies [e3cb3c1]
  - @opengeni/contracts@6.17.0

## 6.16.0

### Patch Changes

- Updated dependencies [fb19875]
- Updated dependencies [54dc5da]
  - @opengeni/contracts@6.16.0

## 6.15.0

### Minor Changes

- dfeab20: Browser operation metrics now tell a website that failed apart from a failure of the browser or its controller. When a page's server does not answer, its name does not resolve, the connection or TLS handshake fails, or it sends an unusable response, browserd sends an operator-only failure reason (`destination_not_answered`, `destination_name_not_resolved`, `destination_connection_failed`, `destination_tls_failed`, `destination_response_invalid`) beside the receipt or error, never inside it, so what callers and models are shown does not change. A generic `outcome_unknown` after input was sent now carries the specific failure behind it (such as `timeout`), and `outcome_unknown` operations are counted with their reason instead of `none`. `OpenGeniInteractionOperationFailureRatio` leaves website failures out of its ratio, so an agent retrying a site that is down no longer pages while browser, controller and authorization failures still do. New contracts exports: `INTERACTION_DESTINATION_FAILURE_REASONS`, `InteractionFailureReason`, `parseInteractionFailureReason` and `BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER`; driver errors in `@opengeni/interaction` gain an optional `failureReason`.

### Patch Changes

- Updated dependencies [708848c]
- Updated dependencies [5525e63]
- Updated dependencies [60d067d]
- Updated dependencies [da60317]
- Updated dependencies [f92ff08]
- Updated dependencies [060c983]
- Updated dependencies [dfeab20]
- Updated dependencies [9885d37]
- Updated dependencies [f22647a]
- Updated dependencies [850b4d5]
  - @opengeni/contracts@6.15.0

## 6.14.0

### Patch Changes

- Updated dependencies [c976c87]
- Updated dependencies [6ae0528]
- Updated dependencies [3b853ca]
- Updated dependencies [dd11dad]
- Updated dependencies [91320a4]
- Updated dependencies [c472500]
  - @opengeni/contracts@6.14.0

## 6.13.0

### Patch Changes

- Updated dependencies [1c7aa2a]
  - @opengeni/contracts@6.13.0

## 6.12.0

### Patch Changes

- Updated dependencies [64fd53f]
- Updated dependencies [281af3a]
- Updated dependencies [e9222e0]
- Updated dependencies [8cc1ddd]
- Updated dependencies [3929153]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [fcdf7de]
- Updated dependencies [bee1e4c]
- Updated dependencies [c0b9f88]
- Updated dependencies [00dd24b]
  - @opengeni/contracts@6.12.0

## 6.11.0

### Patch Changes

- Updated dependencies [9bb1b56]
- Updated dependencies [7e92bda]
- Updated dependencies [88de211]
- Updated dependencies [5dabaa2]
- Updated dependencies [d8e2bbc]
- Updated dependencies [276001c]
- Updated dependencies [0e8b3b2]
- Updated dependencies [90b961f]
- Updated dependencies [f12070a]
- Updated dependencies [56801f4]
- Updated dependencies [a505ce8]
- Updated dependencies [06606ef]
- Updated dependencies [b05587f]
- Updated dependencies [3345899]
- Updated dependencies [11550b6]
- Updated dependencies [d96bc4d]
- Updated dependencies [650e54a]
- Updated dependencies [7ab60df]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [b1b8f58]
- Updated dependencies [57748cf]
- Updated dependencies [04d36ce]
  - @opengeni/contracts@6.11.0

## 6.10.0

### Patch Changes

- Updated dependencies [c9e5547]
- Updated dependencies [a143aaf]
- Updated dependencies [fb37d99]
- Updated dependencies [4fc9529]
- Updated dependencies [b089060]
- Updated dependencies [116acad]
- Updated dependencies [e551a50]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [d717b72]
  - @opengeni/contracts@6.10.0

## 6.9.0

### Patch Changes

- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/contracts@6.9.0

## 6.8.0

### Patch Changes

- Updated dependencies [58b04d1]
- Updated dependencies [feaecf8]
  - @opengeni/contracts@6.8.0

## 6.7.0

### Patch Changes

- Updated dependencies [c08233e]
- Updated dependencies [57237db]
- Updated dependencies [cf35731]
- Updated dependencies [4a7da4c]
  - @opengeni/contracts@6.7.0

## 6.6.0

### Patch Changes

- Updated dependencies [2c76a2a]
- Updated dependencies [09bc485]
- Updated dependencies [2e72a00]
- Updated dependencies [029497c]
- Updated dependencies [3cb05f9]
  - @opengeni/contracts@6.6.0

## 6.5.1

### Patch Changes

- Updated dependencies [f1998df]
- Updated dependencies [3f9ef93]
- Updated dependencies [ebfd447]
- Updated dependencies [7a9c492]
- Updated dependencies [468e8c3]
- Updated dependencies [e4484f1]
- Updated dependencies [7f3d037]
- Updated dependencies [f4f82c0]
- Updated dependencies [317fb4d]
- Updated dependencies [033cd63]
- Updated dependencies [b18bd6c]
- Updated dependencies [83ccc2b]
- Updated dependencies [da9b7e5]
- Updated dependencies [0f7f559]
- Updated dependencies [0f7f559]
- Updated dependencies [de8fc61]
- Updated dependencies [dd7759c]
- Updated dependencies [70c726c]
- Updated dependencies [4682263]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/contracts@6.5.0

## 6.4.0

### Patch Changes

- Updated dependencies [1f918a4]
- Updated dependencies [000c023]
- Updated dependencies [bc5c6d5]
- Updated dependencies [06adef4]
- Updated dependencies [ace882b]
- Updated dependencies [dcb2352]
- Updated dependencies [894121c]
- Updated dependencies [f3e6835]
- Updated dependencies [0b19c29]
- Updated dependencies [b098518]
- Updated dependencies [a99a7d6]
- Updated dependencies [c2f978b]
- Updated dependencies [c59d7f8]
- Updated dependencies [237329e]
- Updated dependencies [bf3cf84]
- Updated dependencies [cdb9d27]
- Updated dependencies [cfce969]
- Updated dependencies [df44bd8]
- Updated dependencies [4bd54f1]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [af8a173]
  - @opengeni/contracts@6.4.0

## 6.3.1

### Patch Changes

- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [b5c112c]
- Updated dependencies [32bc3e9]
- Updated dependencies [923c161]
- Updated dependencies [ced76d5]
- Updated dependencies [40b79c9]
- Updated dependencies [d872b12]
- Updated dependencies [c35704f]
- Updated dependencies [008d073]
- Updated dependencies [d0295f8]
- Updated dependencies [e8b24d1]
- Updated dependencies [f4ad926]
- Updated dependencies [e53c5ad]
- Updated dependencies [a550481]
- Updated dependencies [af8fb16]
- Updated dependencies [139a2be]
- Updated dependencies [1afdda0]
  - @opengeni/contracts@6.3.0

## 6.2.1

### Patch Changes

- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
- Updated dependencies [7af3643]
  - @opengeni/contracts@6.2.0

## 6.1.1

### Patch Changes

- Updated dependencies [0422c7b]
- Updated dependencies [9f02c05]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/contracts@6.1.0

## 6.0.2

### Patch Changes

- Updated dependencies [e1ebd25]
- Updated dependencies [44ba53b]
- Updated dependencies [d4fd76d]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [aa6b340]
- Updated dependencies [12b773f]
- Updated dependencies [7f627c9]
- Updated dependencies [e8bc121]
- Updated dependencies [ecc876a]
- Updated dependencies [f6c6c0f]
- Updated dependencies [09972b5]
- Updated dependencies [cebc433]
- Updated dependencies [0ba40f0]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [a02dca4]
- Updated dependencies [a1a060b]
- Updated dependencies [60c6c56]
- Updated dependencies [177de8d]
- Updated dependencies [d166d88]
- Updated dependencies [66d1e08]
- Updated dependencies [6c5a6b5]
- Updated dependencies [21856c5]
- Updated dependencies [4b0dd0b]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [942fcc1]
- Updated dependencies [fb41dfd]
- Updated dependencies [31e07a6]
- Updated dependencies [a744c56]
- Updated dependencies [a895f0b]
- Updated dependencies [b0f7062]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [0f77b2d]
- Updated dependencies [77f483f]
- Updated dependencies [a1e75dc]
- Updated dependencies [5cab358]
- Updated dependencies [35387c2]
- Updated dependencies [149a15c]
  - @opengeni/contracts@6.0.0

## 5.5.1

### Minor Changes

- 22b129b: On macOS, the controls of a web page in Chrome or another Chromium app can be invoked again: Chrome lists no press action on page elements in the accessibility mode Opengeni enables, so buttons, links, checkboxes and similar page controls showed no actions and invoking them was refused. Selects still take set_value. A pointer click on Chrome's own window controls, such as a background tab, is now sent as a pixel click instead of being reported as done while nothing happened. A keyboard shortcut whose menu item macOS keeps disabled while the app is in the background (Terminal's Close Window) reports that it most likely did nothing, instead of completing.

  Computer action receipts gain an optional `unconfirmedInput` field: the action's click or key press was delivered without any confirmation that the app acted on it. Controllers return it only to callers that ask with the `receiptUnconfirmedInput` query parameter. When it is set and no element changed, the agent's result says the input may not have taken effect.

### Patch Changes

- Updated dependencies [23fb6ef]
- Updated dependencies [f23588a]
- Updated dependencies [1600e2d]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [a4b57e6]
- Updated dependencies [729329e]
- Updated dependencies [e473f84]
- Updated dependencies [4a86d4d]
- Updated dependencies [220c431]
- Updated dependencies [d569481]
- Updated dependencies [8382bdb]
- Updated dependencies [fbcc3cd]
- Updated dependencies [18c7cfa]
- Updated dependencies [b1673ab]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
- Updated dependencies [81502bb]
- Updated dependencies [9c8a5d5]
  - @opengeni/contracts@5.5.0

## 5.4.2

### Patch Changes

- 4488c59: Browser actions no longer report an ordinary page error as a lost controller (`controller_lost`). A dispatch error the driver did not classify is `controller_lost` only when the browser or the connection to it is actually gone; when the browser still answers, or does not answer a short check in time, it is `driver_failed` with an unknown outcome and a message that says which. Inside a browser action, such an error is a definite `driver_failed` failure when no input was sent, and an unknown outcome that names the error once input was sent. When every action ran but the page could not be read afterwards (for example a page whose frames keep changing), the receipt is `completed` without an outline and carries a new `observation_unavailable` note saying so. Clicking an option of a native single-choice dropdown now chooses it, as a person would: the page sees input and change, and an open list then closes without a blur or focus event. A disabled or hidden option is refused. A selection change whose change handler opens a JavaScript dialog, from a click or the `select` action, is no longer reported as an action that did not run. Clicking any other element the page does not render is a definite `invalid_action` refusal, and one removed from the page is a stale-element `locator_not_found`. Receipt notes are now versioned: a caller asks with `receiptNotes=2` (`BROWSER_ACTION_RECEIPT_NOTES_VERSION`) to receive the new note kind, and older callers keep receiving only the kinds they parse.
- 3ee89da: Browser navigation now completes only once the new page has committed, and a page that never stops making requests no longer counts as network idle. Before, `navigate` could return while the tab still showed the previous page, so the next action could find and press its element in the page being left, and `waitUntil: 'network_idle'` reported success after waiting out its full timeout on pages that poll continuously. Now navigate and history steps wait for their own commit (and stop a navigation that never commits), and the outline, URL and screenshot of a result always describe the same document. A network-idle wait on a page that loaded but never went quiet still ends at its timeout and lets the batch carry on, and the action receipt now says so in a new per-action `notes` entry (`kind: "network_busy"`) instead of implying an idle network; a page that never loaded still fails the wait. When the page moves to a new document after an action found its element and just before its first input event, the action looks for its element (named by role, text or another non-ref locator) once more on the new page within its own deadline, and is refused without input only if the element is not there or the page changes again; actions in a fenceEachAction batch, and actions still waiting for their element, keep acting only on their own document as before. A navigation the browser turns into a download ends at once.

  A server that answers with an HTTP error status and no body is now treated like one that sends an error page: the tab shows the browser's page naming the status, and navigate, tab open and browser open complete on it. A browser whose first page fails to load still opens and shows the browser's error page instead of failing the whole open, with a plain line naming the load error, and a navigation that fails to load reports its failure with the error page the tab actually committed.

- 2a181e7: A managed browser's tabs now keep their IDs when the browser is relaunched, and a call naming a tab that no longer exists says why it is gone and how to carry on, instead of only "browser target does not exist". Tab IDs used to be the browser's own target IDs, which change whenever its process is relaunched. When browserd stops a managed browser (after it goes unused for the idle release time, or when its controller restarts), it keeps the browser's tabs in the session directory, as a hash of each page's URL. The next launch on that profile, and the relaunch after a lost browser process or a state capture, matches them to the tabs it reopened, and each reopened tab keeps its earlier ID. A tab is matched only when it is the one tab showing its URL before and after, so tabs that share a URL never take each other's IDs. A controller that reattaches to a running browser after a restart gives its tabs the same IDs. An old tab ID that no reopened tab took over answers that the browser was stopped and relaunched, that this tab was replaced, that its page may be open under a new ID and unsaved page input may be lost, and to list the current tabs. A tab the driver saw close says when, and whether a close-tab call or its page or someone using the browser closed it. Any other unknown ID says to list the current tabs and use one of their IDs. Every message still starts with "browser target does not exist". An action refused before dispatch because its tab is gone now keeps the driver's target_not_found code and explanation instead of a generic driver failure.
- Updated dependencies [931325b]
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [4488c59]
- Updated dependencies [5a48fe7]
- Updated dependencies [3ee89da]
- Updated dependencies [f6298be]
- Updated dependencies [58d272f]
- Updated dependencies [01188c9]
- Updated dependencies [995c16f]
- Updated dependencies [53e1fe5]
- Updated dependencies [d30a243]
- Updated dependencies [659f5a4]
- Updated dependencies [5b9feb9]
- Updated dependencies [de7087a]
- Updated dependencies [cb15454]
- Updated dependencies [a8b429e]
- Updated dependencies [57cfc37]
- Updated dependencies [f20b8fb]
- Updated dependencies [96502c5]
- Updated dependencies [5f332c1]
- Updated dependencies [24b71c6]
- Updated dependencies [54c2f9e]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
- Updated dependencies [30b9cd2]
  - @opengeni/contracts@5.4.0

## 5.3.1

### Patch Changes

- Updated dependencies [c8ddf55]
- Updated dependencies [1988e97]
- Updated dependencies [e7f5d38]
- Updated dependencies [e3782bb]
- Updated dependencies [e1838ff]
- Updated dependencies [ce72530]
- Updated dependencies [4c6bf32]
- Updated dependencies [f3d19a2]
- Updated dependencies [f6f112a]
- Updated dependencies [2dc5e41]
- Updated dependencies [9f6cab2]
- Updated dependencies [6f6c356]
- Updated dependencies [d502ba3]
- Updated dependencies [cccd692]
- Updated dependencies [3fa5c6e]
- Updated dependencies [d6c7c4a]
- Updated dependencies [392db50]
- Updated dependencies [31bca3c]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [627b2f1]
- Updated dependencies [c307566]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [4695d41]
- Updated dependencies [d6c7c4a]
- Updated dependencies [f9f0607]
- Updated dependencies [cc319f3]
- Updated dependencies [3b1d8c1]
- Updated dependencies [7d419e2]
- Updated dependencies [e5446f1]
- Updated dependencies [83682c3]
- Updated dependencies [a9809ee]
- Updated dependencies [acac580]
- Updated dependencies [f3d19a2]
- Updated dependencies [31c3308]
- Updated dependencies [e509f04]
- Updated dependencies [34f54fe]
- Updated dependencies [4e44f04]
- Updated dependencies [c194abb]
- Updated dependencies [0383280]
- Updated dependencies [7c02dbd]
  - @opengeni/contracts@5.3.0

## 5.2.1

### Patch Changes

- Updated dependencies [fb72b9d]
  - @opengeni/contracts@5.2.0

## 5.1.2

### Patch Changes

- @opengeni/contracts@5.1.0

## 5.0.2

### Patch Changes

- Updated dependencies [487bd43]
- Updated dependencies [a9d20b3]
- Updated dependencies [6d29c01]
- Updated dependencies [217ed52]
  - @opengeni/contracts@5.0.0

## 4.8.0

### Patch Changes

- Updated dependencies [85fb89e]
  - @opengeni/contracts@4.8.0

## 4.7.2

### Patch Changes

- Updated dependencies [c6499fc]
- Updated dependencies [a6a1dac]
- Updated dependencies [8301382]
  - @opengeni/contracts@4.7.2

## 4.7.1

### Patch Changes

- @opengeni/contracts@4.7.1

## 4.7.0

### Patch Changes

- Updated dependencies [31095f1]
  - @opengeni/contracts@4.7.0

## 4.6.1

### Patch Changes

- @opengeni/contracts@4.6.0

## 4.5.0

### Patch Changes

- e142b9e: The browser extension now reconnects to the local agent after Chrome stops and later restarts its service worker. A periodic wake-up alarm (new `alarms` permission) reopens the native connection when it is down, so an attached Chrome no longer stays disconnected until a tab event happens. Browser and computer controllers also log the class, frame and redacted message of any dispatch error the driver did not classify, so `controller_lost` failures leave a cause in the agent log.
- Updated dependencies [f838cb7]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
- Updated dependencies [60e9756]
  - @opengeni/contracts@4.5.0

## 4.4.1

### Patch Changes

- Updated dependencies [e697879]
- Updated dependencies [11e56da]
- Updated dependencies [25d1500]
- Updated dependencies [dbc847f]
- Updated dependencies [81a516c]
- Updated dependencies [9c0c6d1]
- Updated dependencies [a75f55e]
- Updated dependencies [84b1a18]
  - @opengeni/contracts@4.4.0

## 4.3.1

### Patch Changes

- Updated dependencies [f1fd83b]
- Updated dependencies [659c01a]
- Updated dependencies [2963eca]
- Updated dependencies [374dd81]
- Updated dependencies [91329fc]
- Updated dependencies [46a2ef3]
- Updated dependencies [579239a]
- Updated dependencies [ffe09c2]
- Updated dependencies [1b57d74]
- Updated dependencies [277c99c]
- Updated dependencies [b20c9b2]
- Updated dependencies [70f0522]
- Updated dependencies [23fed2a]
- Updated dependencies [e4915c1]
- Updated dependencies [16781e5]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [9976132]
- Updated dependencies [724b529]
- Updated dependencies [3915617]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [b95784c]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
  - @opengeni/contracts@4.3.0

## 4.2.0

### Patch Changes

- Updated dependencies [641e179]
- Updated dependencies [e018445]
- Updated dependencies [5715a3e]
- Updated dependencies [47eeb80]
  - @opengeni/contracts@4.2.0

## 4.1.3

### Patch Changes

- @opengeni/contracts@4.1.2

## 4.1.1

### Patch Changes

- Updated dependencies [afff3f9]
- Updated dependencies [57e3a3e]
- Updated dependencies [9be9a82]
  - @opengeni/contracts@4.1.0

## 4.0.4

### Patch Changes

- 9c0c567: A failed browser action now returns the page as it is after the failure, the same outline a successful action returns, so the agent can act on current elements (for example the fresh ref of a control that re-rendered) without a separate observation. Fill on something that is not a text field (a native select, a custom combobox, a checkbox) is refused before any input with the action that works on it, instead of typing into it and reporting an unknown outcome. Observations now show the chosen option of a non-editable combobox, such as a native select; typed text in editable fields stays hidden.
- Updated dependencies [e7113e3]
- Updated dependencies [2f6b8bd]
- Updated dependencies [9482fe0]
- Updated dependencies [2a81601]
- Updated dependencies [71dfe30]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [79ec9fd]
- Updated dependencies [5927aae]
- Updated dependencies [6ab7b55]
- Updated dependencies [3e061d6]
- Updated dependencies [a22ed79]
  - @opengeni/contracts@4.0.0

## 3.4.0

### Patch Changes

- Updated dependencies [28844d8]
- Updated dependencies [ceaf911]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
  - @opengeni/contracts@3.4.0

## 3.3.0

### Patch Changes

- Updated dependencies [38ac98e]
  - @opengeni/contracts@3.3.0

## 3.2.2

### Patch Changes

- Updated dependencies [a0c35a1]
  - @opengeni/contracts@3.2.0

## 3.1.2

### Patch Changes

- Updated dependencies [17d61c6]
- Updated dependencies [1e67711]
- Updated dependencies [0bdb953]
- Updated dependencies [79af429]
- Updated dependencies [877c70d]
  - @opengeni/contracts@3.1.0

## 3.0.0

### Patch Changes

- Updated dependencies [501bb83]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
- Updated dependencies [d367818]
  - @opengeni/contracts@3.0.0

## 2.0.1

### Patch Changes

- Updated dependencies [2ea5f7b]
  - @opengeni/contracts@2.0.1

## 2.0.0

### Patch Changes

- ab03f44: A requested agent update on a busy machine now waits for the machine to become idle instead of failing with `update_busy_work`. The agent accepts the update, reports it as waiting for idle (with the reason), keeps admitting new work, and re-attempts its short idle proof every few seconds until it can apply. Open browser and computer sessions no longer count as busy when a restart would lose nothing: a quiescent managed browser whose owned process survives graceful shutdown and is reattached on its next request, a session whose browser already ended, and a computer session on the machine's own physical seat. Admitted commands, attached browser sessions, browsers without a durable working runtime and isolated virtual desktops still keep the update waiting.
- 055015d: Browser action receipts now say which element each locator resolved to: its role, name, reference, and the nearest dialog, landmark, menu or toolbar around it. A "Close" that hit the page header instead of a dialog is now visible in the receipt. Controllers add the field only when the caller asks for it, and never store it in their operation journal, so older and newer API and controller versions keep working together.
- Updated dependencies [fc57bd2]
- Updated dependencies [04ebc42]
- Updated dependencies [e03f1ff]
- Updated dependencies [c2f4153]
- Updated dependencies [de2d721]
- Updated dependencies [055015d]
- Updated dependencies [1ee99c1]
- Updated dependencies [1756cfe]
- Updated dependencies [40e2542]
- Updated dependencies [6861501]
- Updated dependencies [bfed4f1]
- Updated dependencies [4532435]
- Updated dependencies [f96605f]
- Updated dependencies [496ce55]
- Updated dependencies [3822e5f]
- Updated dependencies [3962da3]
- Updated dependencies [c4dd318]
- Updated dependencies [ce7b403]
- Updated dependencies [445baf4]
- Updated dependencies [5b4a738]
- Updated dependencies [334c470]
- Updated dependencies [96d7167]
- Updated dependencies [f7d53b2]
- Updated dependencies [c13d080]
- Updated dependencies [061ae01]
- Updated dependencies [810d1d9]
- Updated dependencies [8e7cb8d]
- Updated dependencies [6313dd8]
- Updated dependencies [945490f]
- Updated dependencies [8e878ac]
- Updated dependencies [9701372]
- Updated dependencies [bc40348]
- Updated dependencies [5eb1c32]
- Updated dependencies [da01634]
- Updated dependencies [ab3306a]
- Updated dependencies [4cb80a9]
- Updated dependencies [eb68b58]
- Updated dependencies [38b1ba1]
- Updated dependencies [6960770]
- Updated dependencies [3426850]
- Updated dependencies [412671a]
- Updated dependencies [63bf721]
- Updated dependencies [3a4a435]
- Updated dependencies [14343e4]
- Updated dependencies [2b8ee21]
- Updated dependencies [71c42bf]
- Updated dependencies [a390b9e]
- Updated dependencies [6861501]
- Updated dependencies [a81a567]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [322f26c]
- Updated dependencies [945c247]
- Updated dependencies [e8c3557]
- Updated dependencies [5cdfbaa]
- Updated dependencies [5cb6d71]
- Updated dependencies [732a788]
- Updated dependencies [8cf9e0a]
- Updated dependencies [726bdc1]
- Updated dependencies [11779ba]
- Updated dependencies [66b3026]
- Updated dependencies [844c089]
- Updated dependencies [7ce535f]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [7bf1a02]
- Updated dependencies [a13bf1a]
- Updated dependencies [a91718c]
  - @opengeni/contracts@2.0.0

## 1.4.4

### Patch Changes

- 6384dbd: Negotiate native desktop click continuation so viewers send the first click immediately and submit the real second click while its HTTP receipt is pending. Require the exact completed first operation plus one-use native delivery proof, preserve painted-frame coordinates and geometry, and reject failed, unknown, expired or unrelated continuations without replay. Later viewer input waits for both outcomes; Linux physical input serializes without queuing independent background AT-SPI actions. Background native mutation admission fences click proof through completion, cancellation and panic so overlapping work cannot restore authority.

  Keep bounded original Window keyboard/clipboard identities across read-only refreshes, with live object, process, geometry and focus revalidation. Preflight whole key batches before input, and reject Window pointer points covered by another X11 client. Preserve uncertain outcomes after any possible input delivery.

- Updated dependencies [6384dbd]
  - @opengeni/contracts@1.4.4

## 1.4.3

### Patch Changes

- @opengeni/contracts@1.4.3

## 1.4.2

### Patch Changes

- @opengeni/contracts@1.4.2

## 1.4.1

### Patch Changes

- Updated dependencies [9145bad]
- Updated dependencies [f290348]
  - @opengeni/contracts@1.4.1

## 1.4.0

### Patch Changes

- Updated dependencies [bd9521c]
- Updated dependencies [08ce841]
- Updated dependencies [673bb53]
  - @opengeni/contracts@1.4.0

## 1.3.0

### Patch Changes

- Updated dependencies [178b5ae]
- Updated dependencies [414d416]
  - @opengeni/contracts@1.3.0

## 1.2.0

### Patch Changes

- Updated dependencies [21c8904]
- Updated dependencies [d870f32]
  - @opengeni/contracts@1.2.0

## 1.1.0

### Patch Changes

- Updated dependencies [5fd6c55]
- Updated dependencies [c600e3a]
- Updated dependencies [411b3b5]
- Updated dependencies [208dec1]
  - @opengeni/contracts@1.1.0

## 1.0.2

### Patch Changes

- Updated dependencies [4476ca7]
- Updated dependencies [e16aa17]
  - @opengeni/contracts@1.0.1

## 1.0.0

### Major Changes

- Reset package versioning: every published `@opengeni/*` package now releases together at one shared version, starting at 1.0.0. Install all `@opengeni` packages at the same version. Earlier versions are retired.

## 0.4.47

### Patch Changes

- Updated dependencies [aa41b15]
- Updated dependencies [af57cf9]
- Updated dependencies [8ce490f]
- Updated dependencies [692a1f5]
- Updated dependencies [e0d4bd4]
- Updated dependencies [c7c09fd]
- Updated dependencies [2f09c54]
- Updated dependencies [303ed6c]
- Updated dependencies [9ca494c]
- Updated dependencies [3395acc]
- Updated dependencies [18216d2]
- Updated dependencies [746464c]
- Updated dependencies [6cdc0aa]
- Updated dependencies [0fba21e]
- Updated dependencies [97d4f07]
- Updated dependencies [14e95e9]
- Updated dependencies [8323e90]
  - @opengeni/contracts@5.8.0

## 0.4.46

### Patch Changes

- Updated dependencies [12ef019]
- Updated dependencies [45e1b4f]
- Updated dependencies [da4ba6f]
- Updated dependencies [697263e]
- Updated dependencies [56584f9]
- Updated dependencies [31e3771]
- Updated dependencies [76ff363]
- Updated dependencies [d2fe11d]
- Updated dependencies [cbb3e36]
- Updated dependencies [479ec20]
- Updated dependencies [70af8bb]
- Updated dependencies [3a921bf]
  - @opengeni/contracts@5.7.0

## 0.4.45

### Patch Changes

- Updated dependencies [e5b0123]
- Updated dependencies [4762e1a]
  - @opengeni/contracts@5.6.0

## 0.4.44

### Patch Changes

- 55f1cdd: Checkpoint managed browsers before provider expiry through existing encrypted
  suspension receipts. Exact lease and controller claims fence capture, publication
  and cleanup; retries retain one operation and never recapture a committed artifact.
  Share browser authority derivation through leaf exports used by API and worker.
- Updated dependencies [a6ff780]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [fd5fb34]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [f874217]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [3545ca3]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
  - @opengeni/contracts@5.5.0

## 0.4.43

### Patch Changes

- Updated dependencies [01f50bf]
- Updated dependencies [3f9c757]
- Updated dependencies [378327b]
- Updated dependencies [872391f]
- Updated dependencies [aad6598]
- Updated dependencies [6146167]
- Updated dependencies [3f9c757]
- Updated dependencies [9732749]
- Updated dependencies [6f28afd]
- Updated dependencies [a6854a7]
- Updated dependencies [b591ea1]
- Updated dependencies [a82657f]
- Updated dependencies [cabfc5e]
- Updated dependencies [8669490]
- Updated dependencies [7a08660]
- Updated dependencies [57f030c]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [f986809]
- Updated dependencies [1ea4c69]
- Updated dependencies [11151c6]
- Updated dependencies [30414a0]
- Updated dependencies [514f8ea]
- Updated dependencies [b28d5fa]
- Updated dependencies [e193b13]
- Updated dependencies [14990d0]
- Updated dependencies [bcd9988]
- Updated dependencies [d1f4724]
  - @opengeni/contracts@5.4.0

## 0.4.42

### Patch Changes

- 509513d: Accept synchronous iterables when restoring operation journals, allowing controllers to recover durable receipts without retaining every observation graph in memory at once. Existing array inputs remain supported.

## 0.4.41

### Patch Changes

- ab4d25f: Release settled interaction receipt memory after successful durable persistence. Optional journal readers restore exact hash-bound receipts on replay; unavailable or changed records fail closed without repeating input. Controllers without durable readers retain bounded-entry compressed receipts.
- Updated dependencies [1842911]
- Updated dependencies [585f2c1]
- Updated dependencies [ec707de]
- Updated dependencies [3aab8f9]
  - @opengeni/contracts@5.3.0

## 0.4.40

### Patch Changes

- Updated dependencies [084616e]
- Updated dependencies [1a427e0]
- Updated dependencies [6eb431b]
- Updated dependencies [48a8774]
- Updated dependencies [e422b62]
- Updated dependencies [bd365b7]
  - @opengeni/contracts@5.2.0

## 0.4.39

### Patch Changes

- Updated dependencies [23f4717]
  - @opengeni/contracts@5.1.1

## 0.4.38

### Patch Changes

- Updated dependencies [d92af11]
- Updated dependencies [f60ca2b]
- Updated dependencies [86c710a]
- Updated dependencies [2f8bc58]
  - @opengeni/contracts@5.1.0

## 0.4.37

### Patch Changes

- 9d9b94b: Keep the published dependency closure aligned with the updated plugin removal
  contracts. The SDK exposes named removal outcomes and optional preview-token
  confirmation alongside the existing installation-version check.
- Updated dependencies [6d0a4de]
- Updated dependencies [c64a94f]
- Updated dependencies [1c924ed]
- Updated dependencies [c31a951]
- Updated dependencies [f90d628]
- Updated dependencies [aa09567]
- Updated dependencies [d1ab270]
- Updated dependencies [c8bb974]
- Updated dependencies [3fa175e]
- Updated dependencies [332a02d]
- Updated dependencies [132b945]
- Updated dependencies [779b16b]
- Updated dependencies [1cb688d]
- Updated dependencies [621201d]
- Updated dependencies [f90d628]
- Updated dependencies [1bfb6a4]
- Updated dependencies [7e2436a]
- Updated dependencies [9d9b94b]
- Updated dependencies [c66ba31]
- Updated dependencies [f7c9169]
- Updated dependencies [0ea365c]
  - @opengeni/contracts@5.0.0

## 0.4.36

### Patch Changes

- Updated dependencies [7746251]
- Updated dependencies [85cafd0]
  - @opengeni/contracts@4.1.0

## 0.4.35

### Patch Changes

- Updated dependencies [50ac837]
- Updated dependencies [ad9dc2f]
- Updated dependencies [750060c]
- Updated dependencies [da4a85f]
- Updated dependencies [123cf57]
- Updated dependencies [efeaa9c]
  - @opengeni/contracts@4.0.0

## 0.4.34

### Patch Changes

- Updated dependencies [4e2b59d]
- Updated dependencies [488a69b]
- Updated dependencies [935af4e]
- Updated dependencies [d08dbb6]
  - @opengeni/contracts@3.1.0

## 0.4.33

### Patch Changes

- Updated dependencies [e1a50ba]
  - @opengeni/contracts@3.0.2

## 0.4.32

### Patch Changes

- Updated dependencies [6a60a58]
  - @opengeni/contracts@3.0.1

## 0.4.31

### Patch Changes

- Updated dependencies [cffd21b]
- Updated dependencies [f8be7df]
- Updated dependencies [cffd21b]
  - @opengeni/contracts@3.0.0

## 0.4.30

### Patch Changes

- Updated dependencies [1b0f4f2]
  - @opengeni/contracts@2.15.2

## 0.4.29

### Patch Changes

- Updated dependencies [068be26]
- Updated dependencies [2fa33e4]
  - @opengeni/contracts@2.15.1

## 0.4.28

### Patch Changes

- Updated dependencies [231b103]
- Updated dependencies [392c575]
- Updated dependencies [9827c25]
- Updated dependencies [5904fd1]
- Updated dependencies [14dd6fe]
  - @opengeni/contracts@2.15.0

## 0.4.27

### Patch Changes

- Updated dependencies [22a6704]
- Updated dependencies [4536385]
- Updated dependencies [7dac7e3]
- Updated dependencies [fa2b99a]
- Updated dependencies [fa12951]
- Updated dependencies [c1dc59b]
- Updated dependencies [1fc0889]
- Updated dependencies [d06450c]
- Updated dependencies [d9dbd5d]
- Updated dependencies [c69ad5f]
- Updated dependencies [1c4b707]
- Updated dependencies [c90f3fc]
- Updated dependencies [414946c]
- Updated dependencies [0c39126]
- Updated dependencies [0c39126]
- Updated dependencies [575af5b]
- Updated dependencies [6de9fe3]
- Updated dependencies [cda46e8]
- Updated dependencies [b1d3673]
- Updated dependencies [2fb17fd]
- Updated dependencies [3a29372]
- Updated dependencies [107aa14]
- Updated dependencies [d8a70ec]
- Updated dependencies [0a81cc8]
  - @opengeni/contracts@2.14.0

## 0.4.26

### Patch Changes

- Updated dependencies [6b65383]
  - @opengeni/contracts@2.13.0

## 0.4.25

### Patch Changes

- Updated dependencies [d63ee0f]
- Updated dependencies [b420912]
  - @opengeni/contracts@2.12.0

## 0.4.24

### Patch Changes

- Updated dependencies [38de50d]
- Updated dependencies [8b42f58]
- Updated dependencies [0214875]
- Updated dependencies [e2a668b]
- Updated dependencies [9c45eae]
  - @opengeni/contracts@2.11.1

## 0.4.23

### Patch Changes

- Updated dependencies [8f81b57]
  - @opengeni/contracts@2.11.0

## 0.4.22

### Patch Changes

- Updated dependencies [2d0fad4]
- Updated dependencies [9fe5c5b]
- Updated dependencies [c356468]
- Updated dependencies [9af1666]
  - @opengeni/contracts@2.10.0

## 0.4.21

### Patch Changes

- Updated dependencies [5b9acd1]
  - @opengeni/contracts@2.9.2

## 0.4.20

### Patch Changes

- Updated dependencies [b471a90]
- Updated dependencies [96624a7]
- Updated dependencies [4bacdd3]
  - @opengeni/contracts@2.9.1

## 0.4.19

### Patch Changes

- Updated dependencies [699477a]
- Updated dependencies [ddce5cc]
- Updated dependencies [132c8d3]
- Updated dependencies [88b6b48]
  - @opengeni/contracts@2.9.0

## 0.4.18

### Patch Changes

- Updated dependencies [595939e]
- Updated dependencies [80d7594]
  - @opengeni/contracts@2.8.0

## 0.4.17

### Patch Changes

- Updated dependencies [c116379]
  - @opengeni/contracts@2.7.1

## 0.4.16

### Patch Changes

- Updated dependencies [7238fa4]
  - @opengeni/contracts@2.7.0

## 0.4.15

### Patch Changes

- Updated dependencies [a7912ea]
- Updated dependencies [9ef491b]
- Updated dependencies [986f5fe]
- Updated dependencies [6e12f3a]
  - @opengeni/contracts@2.6.0

## 0.4.14

### Patch Changes

- Updated dependencies [76d6396]
- Updated dependencies [b5071cf]
  - @opengeni/contracts@2.5.0

## 0.4.13

### Patch Changes

- Updated dependencies [47b88d3]
- Updated dependencies [c5e4684]
- Updated dependencies [977fa0f]
- Updated dependencies [9d251cb]
- Updated dependencies [dc10a36]
  - @opengeni/contracts@2.4.0

## 0.4.12

### Patch Changes

- Updated dependencies [1b21135]
- Updated dependencies [f30555c]
- Updated dependencies [47ccfab]
- Updated dependencies [b74e557]
- Updated dependencies [b2cd0f0]
  - @opengeni/contracts@2.3.0

## 0.4.11

### Patch Changes

- Updated dependencies [4be2055]
- Updated dependencies [de3f376]
- Updated dependencies [e6ffdc7]
- Updated dependencies [0b3b8df]
- Updated dependencies [bbd19e0]
- Updated dependencies [e91d89e]
- Updated dependencies [5d664d8]
  - @opengeni/contracts@2.2.0

## 0.4.10

### Patch Changes

- Updated dependencies [ab81e47]
  - @opengeni/contracts@2.1.1

## 0.4.9

### Patch Changes

- Updated dependencies [3e1ad07]
- Updated dependencies [438e476]
- Updated dependencies [ebb3669]
- Updated dependencies [dc8c73f]
- Updated dependencies [9b4d5d5]
- Updated dependencies [492fb71]
- Updated dependencies [fbc760e]
- Updated dependencies [650d6f9]
- Updated dependencies [650d6f9]
- Updated dependencies [fe54954]
- Updated dependencies [f7497fd]
- Updated dependencies [ff011e6]
- Updated dependencies [ba0be3d]
- Updated dependencies [5b509be]
- Updated dependencies [c7cafb1]
- Updated dependencies [5a651c8]
- Updated dependencies [29a44c2]
- Updated dependencies [48b9f09]
  - @opengeni/contracts@2.1.0

## 0.4.8

### Patch Changes

- Updated dependencies [1c78ed0]
- Updated dependencies [f4afa19]
- Updated dependencies [8583779]
- Updated dependencies [79ee99b]
- Updated dependencies [2cb04e0]
- Updated dependencies [6d22ab5]
  - @opengeni/contracts@2.0.0

## 0.4.7

### Patch Changes

- Updated dependencies [b05130a]
- Updated dependencies [55e0417]
  - @opengeni/contracts@1.4.0

## 0.4.6

### Patch Changes

- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
  - @opengeni/contracts@1.3.0

## 0.4.5

### Patch Changes

- Updated dependencies [ca75ed9]
- Updated dependencies [c297fc0]
- Updated dependencies [91d5caf]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [e9aabaa]
- Updated dependencies [1f860f0]
- Updated dependencies [c297fc0]
- Updated dependencies [22c0c21]
- Updated dependencies [4eb7abd]
- Updated dependencies [89d4ab3]
- Updated dependencies [7454580]
- Updated dependencies [16cbd7b]
- Updated dependencies [30ba620]
- Updated dependencies [d168b8f]
- Updated dependencies [6860c5f]
- Updated dependencies [f72563d]
- Updated dependencies [c297fc0]
- Updated dependencies [6c45ceb]
- Updated dependencies [c297fc0]
  - @opengeni/contracts@1.2.0

## 0.4.4

### Patch Changes

- e0e0102: Unify browser, computer, identity, realtime, and Codemode behavior across managed sandboxes and connected machines.
- Updated dependencies [90c0c3e]
- Updated dependencies [9c4e0b8]
- Updated dependencies [e0e0102]
- Updated dependencies [d7dfc01]
- Updated dependencies [ffbbf4c]
- Updated dependencies [d34dd9a]
- Updated dependencies [eeb7cb6]
- Updated dependencies [c3f0598]
- Updated dependencies [d2f172c]
- Updated dependencies [04b1a1f]
- Updated dependencies [c056063]
  - @opengeni/contracts@1.1.0

## 0.4.3

### Patch Changes

- Updated dependencies [448117d]
  - @opengeni/contracts@1.0.1

## 0.4.2

### Patch Changes

- Updated dependencies [083387e]
- Updated dependencies [11913b7]
  - @opengeni/contracts@1.0.0

## 0.4.1

### Patch Changes

- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
  - @opengeni/contracts@0.50.0

## 0.4.0

### Minor Changes

- b0b2bed: Add unified browser and computer interaction APIs, reusable browser identities, native input, live streaming, and React viewer controls across managed sandboxes and connected machines.

### Patch Changes

- Updated dependencies [b0b2bed]
  - @opengeni/contracts@0.49.0

## 0.3.3

### Patch Changes

- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
  - @opengeni/contracts@0.48.0

## 0.3.2

### Patch Changes

- Updated dependencies [1e78f58]
- Updated dependencies [1e78f58]
- Updated dependencies [746bbbe]
- Updated dependencies [9849e25]
- Updated dependencies [1e78f58]
  - @opengeni/contracts@0.47.0

## 0.3.1

### Patch Changes

- Updated dependencies [3d74340]
  - @opengeni/contracts@0.46.0

## 0.3.0

### Minor Changes

- d2def0c: Add the complete browser-native and semantic computer interaction system across managed sandboxes, Connected Machines, attached Chrome, and external browser placements. Ship durable browser identities, authentication repair, network routing, downloads/uploads, shared causal control, public SDK and React workbench surfaces, and one exact MCP/Codemode execution catalog with native Connected Machine access.

### Patch Changes

- Updated dependencies [d2def0c]
- Updated dependencies [5215c0e]
- Updated dependencies [d15d3e8]
- Updated dependencies [733c22f]
  - @opengeni/contracts@0.45.0

## 0.2.2

### Patch Changes

- Updated dependencies [b57d61f]
- Updated dependencies [5c5ea4a]
  - @opengeni/contracts@0.44.1

## 0.2.1

### Patch Changes

- Updated dependencies [8b6803a]
- Updated dependencies [aeb07f4]
- Updated dependencies [ff7203c]
  - @opengeni/contracts@0.44.0

## 0.2.0

### Minor Changes

- dcfe6eb: Add canonical attempt-scoped CodeMode, browser and computer interaction, and durable collaborative editable artifacts. Agents and humans now share one artifact head through the same application authority; direct MCP and CodeMode support bounded inspection, fenced edits, trusted Office import, and asynchronous export to workspace files. The session UI gains a first-class Artifacts workspace, and React interaction viewers move to an explicit lazy-loadable subpath.

### Patch Changes

- Updated dependencies [b46f4de]
- Updated dependencies [2f4ce5e]
- Updated dependencies [d55a093]
- Updated dependencies [dcfe6eb]
- Updated dependencies [ad9123b]
- Updated dependencies [31666e2]
- Updated dependencies [bd5514e]
- Updated dependencies [90eea29]
- Updated dependencies [a858835]
- Updated dependencies [5fcad0a]
  - @opengeni/contracts@0.43.0
