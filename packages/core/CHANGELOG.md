## 1.23.1 (2026-12-31)

### 🩹 Fixes

- **core:** refuse a bridge mixing real and test networks ([#808](https://github.com/JustaLab-co/jaw-mono/pull/808))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.23.0 (2026-12-30)

### 🚀 Features

- **ui,keys:** show the success tick after a transaction or grant, and open the dialog on its own screen (ENGR-1235) ([#795](https://github.com/JustaLab-co/jaw-mono/pull/795))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.22.1 (2026-12-23)

### 🩹 Fixes

- **core:** create a passkey when the browser returns no public key (ENGR-1538) ([#794](https://github.com/JustaLab-co/jaw-mono/pull/794))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.22.0 (2026-12-23)

### 🚀 Features

- **core,wagmi:** add an onramp preference and a token to wallet_addFunds (ENGR-1769) ([#788](https://github.com/JustaLab-co/jaw-mono/pull/788))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.21.4 (2026-12-18)

### 🩹 Fixes

- **core:** match the approval of a grant by its hash ([#777](https://github.com/JustaLab-co/jaw-mono/pull/777))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.21.3 (2026-12-17)

### 🩹 Fixes

- **core:** size spender prefund to cover the disconnect fee ([#770](https://github.com/JustaLab-co/jaw-mono/pull/770))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.21.2 (2026-12-16)

### 🩹 Fixes

- **keys:** continue in a popup when a passkey is refused in the iframe ([#764](https://github.com/JustaLab-co/jaw-mono/pull/764))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.21.1 (2026-12-15)

### 🩹 Fixes

- **repo:** surface or annotate errors swallowed by catch handlers ([#761](https://github.com/JustaLab-co/jaw-mono/pull/761))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.21.0 (2026-12-10)

### 🚀 Features

- **ui:** state call rules on the grant screen and estimate their creates (ENGR-1676) ([#751](https://github.com/JustaLab-co/jaw-mono/pull/751))

### ❤️ Thank You

- Nikhil Kumar @nikhilkumar1612

## 1.20.0 (2026-12-10)

### 🚀 Features

- **core,wagmi:** make a call's CallRules rule in the grant batch (ENGR-1676) ([#749](https://github.com/JustaLab-co/jaw-mono/pull/749))

### ❤️ Thank You

- Nikhil Kumar @nikhilkumar1612

## 1.19.0 (2026-12-08)

### 🚀 Features

- **core:** add wallet_derivePrivacyKeys for passkey-derived privacy keys (ENGR-1591) ([#743](https://github.com/JustaLab-co/jaw-mono/pull/743))

### ❤️ Thank You

- Nikhil Kumar @nikhilkumar1612

## 1.18.2 (2026-12-07)

### 🩹 Fixes

- **core:** refuse a field type with a malformed array suffix that reaches a struct ([#742](https://github.com/JustaLab-co/jaw-mono/pull/742))

### ❤️ Thank You

- Nikhil Kumar @nikhilkumar1612

## 1.18.1 (2026-12-07)

### 🩹 Fixes

- **ui:** keep permission screens open on a fee refusal ([#725](https://github.com/JustaLab-co/jaw-mono/pull/725))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.18.0 (2026-12-03)

### 🚀 Features

- **core:** check each fee token after the calls ([e9eea05f](https://github.com/JustaLab-co/jaw-mono/commit/e9eea05f))

### 🩹 Fixes

- **core:** keep the quote status and code as cause ([62f448d0](https://github.com/JustaLab-co/jaw-mono/commit/62f448d0))
- **core:** try every quote the paymaster has not refused ([b208a607](https://github.com/JustaLab-co/jaw-mono/commit/b208a607))
- **core:** retry the estimate when the paymaster refuses a token ([f4f7aba4](https://github.com/JustaLab-co/jaw-mono/commit/f4f7aba4))
- **core:** keep the -32602 code on a typed fee refusal ([08421fda](https://github.com/JustaLab-co/jaw-mono/commit/08421fda))
- **core:** keep the first quote over a token read empty ([917d608f](https://github.com/JustaLab-co/jaw-mono/commit/917d608f))
- **core:** decode each balance read after the calls alone ([b76de050](https://github.com/JustaLab-co/jaw-mono/commit/b76de050))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.17.1 (2026-12-03)

### 🩹 Fixes

- **core:** refuse typed data primary types no account accepts ([#713](https://github.com/JustaLab-co/jaw-mono/pull/713))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.17.0 (2026-12-03)

### 🚀 Features

- **core:** check each fee token after the calls ([#711](https://github.com/JustaLab-co/jaw-mono/pull/711))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.16.1 (2026-12-03)

### 🩹 Fixes

- **repo:** rebuild after bump and strip css from types ([#710](https://github.com/JustaLab-co/jaw-mono/pull/710))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.16.0 (2026-12-02)

### 🚀 Features

- **core:** read Safe 1.5.0 transactions and creations (ENGR-1541) ([#704](https://github.com/JustaLab-co/jaw-mono/pull/704))

### ❤️ Thank You

- Nikhil Kumar @nikhilkumar1612

## 1.15.0 (2026-12-01)

### 🚀 Features

- **core:** send a passkey ownership proof with authenticator info updates (ENGR-1530) ([#688](https://github.com/JustaLab-co/jaw-mono/pull/688))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.14.0 (2026-11-26)

### 🚀 Features

- **core:** webAuthn prf support for jaw passkeys ([#681](https://github.com/JustaLab-co/jaw-mono/pull/681))

### ❤️ Thank You

- Nikhil Kumar @nikhilkumar1612

## 1.13.2 (2026-11-25)

### 🩹 Fixes

- **core:** approve the quoted erc-20 paymaster, capped by own estimate ([#673](https://github.com/JustaLab-co/jaw-mono/pull/673))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.13.1 (2026-11-25)

### 🩹 Fixes

- **core:** approve the erc-20 paymaster with a 1.25x margin ([#676](https://github.com/JustaLab-co/jaw-mono/pull/676))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.13.0 (2026-11-24)

### 🚀 Features

- **core:** carry an optional note on permission grants ([#669](https://github.com/JustaLab-co/jaw-mono/pull/669))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.12.1 (2026-11-20)

### 🩹 Fixes

- **keys:** refuse a request for an account the app isn't connected as ([#665](https://github.com/JustaLab-co/jaw-mono/pull/665))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.12.0 (2026-11-18)

### 🚀 Features

- **core:** carry the paymaster's native-to-USD rate on token quotes ([#656](https://github.com/JustaLab-co/jaw-mono/pull/656))

### ❤️ Thank You

- Nikhil Kumar @nikhilkumar1612

## 1.11.0 (2026-11-17)

### 🚀 Features

- support dynamic fee token selection ([#653](https://github.com/JustaLab-co/jaw-mono/pull/653))

### ❤️ Thank You

- Nikhil Kumar @nikhilkumar1612

## 1.10.7 (2026-11-12)

### 🩹 Fixes

- **core:** approve the ERC-20 paymaster at 0xcCE758d0 ([#648](https://github.com/JustaLab-co/jaw-mono/pull/648))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.10.6 (2026-11-12)

### 🩹 Fixes

- **core:** approve the JAW ERC-20 paymaster instead of Pimlico's ([#646](https://github.com/JustaLab-co/jaw-mono/pull/646))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.10.5 (2026-11-11)

### 🩹 Fixes

- **ui:** read call reverts from the core estimation error ([#636](https://github.com/JustaLab-co/jaw-mono/pull/636))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.10.4 (2026-11-09)

### 🩹 Fixes

- **core:** refuse names colliding with more allowance functions ([8b1523f4](https://github.com/JustaLab-co/jaw-mono/commit/8b1523f4))
- **core:** refuse a signature that collides with a token function ([13f90bd9](https://github.com/JustaLab-co/jaw-mono/commit/13f90bd9))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.10.3 (2026-10-30)

### 🩹 Fixes

- **ui:** name the dApp when fetching the bridge table ([#611](https://github.com/JustaLab-co/jaw-mono/pull/611))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.10.2 (2026-10-30)

### 🩹 Fixes

- **core:** update axios and qs past their advisories ([#607](https://github.com/JustaLab-co/jaw-mono/pull/607))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.10.1 (2026-10-30)

### 🩹 Fixes

- **core:** refuse a grant call whose selector and functionSignature disagree ([#598](https://github.com/JustaLab-co/jaw-mono/pull/598))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.10.0 (2026-10-29)

### 🚀 Features

- **core:** export the bridge app name sanitizer ([#601](https://github.com/JustaLab-co/jaw-mono/pull/601))

### ❤️ Thank You

- Mariano Aguero

## 1.9.0 (2026-10-27)

### 🚀 Features

- **core:** let a grant carry a call checker ([#572](https://github.com/JustaLab-co/jaw-mono/pull/572))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.8.0 (2026-10-27)

### 🚀 Features

- **core:** prefund the spender in the native coin ([#579](https://github.com/JustaLab-co/jaw-mono/pull/579))

### ❤️ Thank You

- Mariano Aguero

## 1.7.1 (2026-10-21)

### 🩹 Fixes

- **core:** hand sendCalls callers the userop hash before sending ([#524](https://github.com/JustaLab-co/jaw-mono/pull/524))

### ❤️ Thank You

- Mariano Aguero

## 1.7.0 (2026-10-19)

### 🚀 Features

- **core:** add pending to the revoke permission response ([#429](https://github.com/JustaLab-co/jaw-mono/pull/429))

### ❤️ Thank You

- Mariano Aguero

## 1.6.4 (2026-10-14)

### 🩹 Fixes

- **core:** mask apikey and api_key params in any case ([e1d2e2b8](https://github.com/JustaLab-co/jaw-mono/commit/e1d2e2b8))
- **core:** mask the api key in rpc error logs ([535c8a71](https://github.com/JustaLab-co/jaw-mono/commit/535c8a71))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.6.3 (2026-10-13)

### 🩹 Fixes

- **core:** keep each account's address fixed by storing the record it was created from ([#374](https://github.com/JustaLab-co/jaw-mono/pull/374))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.6.2 (2026-10-09)

### 🩹 Fixes

- **core:** send passkey requests to the configured serverUrl ([#373](https://github.com/JustaLab-co/jaw-mono/pull/373))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.6.1 (2026-10-06)

### 🩹 Fixes

- add support for adi chain ([#366](https://github.com/JustaLab-co/jaw-mono/pull/366))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.6.0 (2026-10-01)

### 🚀 Features

- agentic payments batch ([#315](https://github.com/JustaLab-co/jaw-mono/pull/315))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.5.5 (2026-09-30)

### 🩹 Fixes

- **core:** finish the popup handshake when the dApp sends no referrer ([#360](https://github.com/JustaLab-co/jaw-mono/pull/360))
- **core:** report expired sessions without logging the passkey out ([#356](https://github.com/JustaLab-co/jaw-mono/pull/356))

### ❤️ Thank You

- Ghadi @Ghadi8
- Mariano Aguero @mariano-aguero

## 1.5.4 (2026-09-29)

### 🩹 Fixes

- **cli:** drop relay key exchanges whose key does not import ([#353](https://github.com/JustaLab-co/jaw-mono/pull/353))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.5.3 (2026-09-29)

### 🩹 Fixes

- **core:** encode erc-7739 typed data signatures as solady expects ([#351](https://github.com/JustaLab-co/jaw-mono/pull/351))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.5.2 (2026-09-29)

### 🩹 Fixes

- add Citrea mainnet support ([#359](https://github.com/JustaLab-co/jaw-mono/pull/359))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.5.1 (2026-09-24)

### 🩹 Fixes

- **core:** stop reporting landed user operations as failed ([#357](https://github.com/JustaLab-co/jaw-mono/pull/357))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.5.0 (2026-09-23)

### 🚀 Features

- **core:** let the backend decide whether a request is served ([#321](https://github.com/JustaLab-co/jaw-mono/pull/321))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.4.3 (2026-09-18)

### 🩹 Fixes

- add funds section ([#340](https://github.com/JustaLab-co/jaw-mono/pull/340))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.4.2 (2026-09-17)

### 🩹 Fixes

- **deps:** bump viem to 2.56.7, drop local arc/hyveChain definitions ([#343](https://github.com/JustaName-id/jaw-mono/pull/343))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.4.1 (2026-09-16)

### 🩹 Fixes

- add support for arc mainnet ([#341](https://github.com/JustaName-id/jaw-mono/pull/341))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.4.0 (2026-09-15)

### 🚀 Features

- add funds ([#303](https://github.com/JustaName-id/jaw-mono/pull/303))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.3.2 (2026-09-14)

### 🩹 Fixes

- add support for Monad ([#337](https://github.com/JustaName-id/jaw-mono/pull/337))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.3.1 (2026-09-14)

### 🩹 Fixes

- add support for Unichain and Hyvechain ([#336](https://github.com/JustaName-id/jaw-mono/pull/336))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.3.0 (2026-09-03)

### 🚀 Features

- **core,cli:** let the grant leave the spender able to pay for its own first op ([2765cf40](https://github.com/JustaName-id/jaw-mono/commit/2765cf40))

### 🩹 Fixes

- **core:** size the paymaster approval over the batch the prefund is in ([ea8d3056](https://github.com/JustaName-id/jaw-mono/commit/ea8d3056))
- **core:** send an even yParity as one byte, the way the send path does ([0bd189b7](https://github.com/JustaName-id/jaw-mono/commit/0bd189b7))
- **core:** take the tightest allowance as the prefund ceiling ([9958a38c](https://github.com/JustaName-id/jaw-mono/commit/9958a38c))
- **core:** take the widest allowance when a token carries several periods ([e1726a10](https://github.com/JustaName-id/jaw-mono/commit/e1726a10))
- **core:** bound the prefund by what the permission lets the session spend ([3831454d](https://github.com/JustaName-id/jaw-mono/commit/3831454d))
- **core,ui:** price the prefund off the wallet's own paymaster ([2ae91627](https://github.com/JustaName-id/jaw-mono/commit/2ae91627))
- **core,cli:** close two edges the last two commits left open ([1a05732d](https://github.com/JustaName-id/jaw-mono/commit/1a05732d))
- **core:** decide the prefund fee against the token it actually sends ([340a57bb](https://github.com/JustaName-id/jaw-mono/commit/340a57bb))
- **core:** stop the approval from going missing or to the wrong spender ([93a67eb8](https://github.com/JustaName-id/jaw-mono/commit/93a67eb8))
- **core,cli:** size the approval over the sent userOp, and stop failing silently ([ac01c82e](https://github.com/JustaName-id/jaw-mono/commit/ac01c82e))
- **core,cli:** resolve the paymaster once, so the approval matches the send ([b66338f7](https://github.com/JustaName-id/jaw-mono/commit/b66338f7))
- **cli,core:** review follow-ups for the ERC-7739 wrapped signer ([04ea5e3f](https://github.com/JustaName-id/jaw-mono/commit/04ea5e3f))
- **core:** expose the EIP-7702 authorization on the smart account ([baa76467](https://github.com/JustaName-id/jaw-mono/commit/baa76467))
- **core:** carry the EIP-7702 authorization through paymaster gas estimation ([d204986f](https://github.com/JustaName-id/jaw-mono/commit/d204986f))

### ❤️ Thank You

- Claude Code
- Ghadi Mhawej
- Mariano Aguero @mariano-aguero

## 1.2.3 (2026-08-20)

### 🩹 Fixes

- **repo:** relicense under apache-2.0 and drop dos chain ([#287](https://github.com/JustaName-id/jaw-mono/pull/287))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.2.2 (2026-08-19)

### 🩹 Fixes

- **ui:** measure asset preview with viem's traceAssetChanges ([#270](https://github.com/JustaName-id/jaw-mono/pull/270))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.2.1 (2026-08-19)

### 🩹 Fixes

- theme configuration across screens ([#286](https://github.com/JustaName-id/jaw-mono/pull/286))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.2.0 (2026-08-17)

### 🚀 Features

- keys ui revamp ([#248](https://github.com/JustaName-id/jaw-mono/pull/248))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.1.4 (2026-08-05)

### 🩹 Fixes

- **core:** accept EIP-5792 v2.0.0 wallet_sendCalls envelopes explicitly ([#260](https://github.com/JustaName-id/jaw-mono/pull/260))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.1.3 (2026-08-04)

### 🩹 Fixes

- **core:** pass proper chain block time to client config ([#257](https://github.com/JustaName-id/jaw-mono/pull/257))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.1.2 (2026-07-30)

### 🩹 Fixes

- **wagmi,core:** forward the chainId param in wallet_getPermissions ([#253](https://github.com/JustaName-id/jaw-mono/pull/253))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.1.1 (2026-07-28)

### 🩹 Fixes

- add soneium support ([#252](https://github.com/JustaName-id/jaw-mono/pull/252))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.1.0 (2026-07-27)

### 🚀 Features

- **core:** report wallet signatures for per-workspace analytics ([#250](https://github.com/JustaName-id/jaw-mono/pull/250))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.0.9 (2026-07-16)

### 🩹 Fixes

- **core:** don't re-handshake at the iframe after a first popup conne… ([#243](https://github.com/JustaName-id/jaw-mono/pull/243))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.0.8 (2026-07-16)

### 🩹 Fixes

- **core,keys:** persist 'Continue as' across visits in embedded mode ([#238](https://github.com/JustaName-id/jaw-mono/pull/238))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.0.7 (2026-07-15)

### 🩹 Fixes

- add icons to the tx screen ([#242](https://github.com/JustaName-id/jaw-mono/pull/242))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.0.6 (2026-07-10)

### 🩹 Fixes

- add Robinhood Chain support ([#237](https://github.com/JustaName-id/jaw-mono/pull/237))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.0.5 (2026-07-06)

### 🩹 Fixes

- gas estimation using eth_simulateV1 ([#226](https://github.com/JustaName-id/jaw-mono/pull/226))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 1.0.4 (2026-07-02)

### 🩹 Fixes

- **core,ui:** show the realistic ERC-20 gas fee and approve the worst-case ceiling ([#225](https://github.com/JustaName-id/jaw-mono/pull/225))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.0.3 (2026-06-23)

### 🩹 Fixes

- **core:** force pointer-events:auto on iframe transport dialog ([#214](https://github.com/JustaName-id/jaw-mono/pull/214))

### ❤️ Thank You

- Ghadi @Ghadi8

## 1.0.2 (2026-06-23)

### 🩹 Fixes

- **core,keys:** re-establish iframe session on Safari instead of "No session found" ([#209](https://github.com/JustaName-id/jaw-mono/pull/209))

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 1.0.1 (2026-06-22)

### 🩹 Fixes

- **core:** fallback to popup for non-secure http environments ([#208](https://github.com/JustaName-id/jaw-mono/pull/208))

### ❤️ Thank You

- Ghadi @Ghadi8

# 1.0.0 (2026-06-22)

### 🚀 Features

- ⚠️  embedded iframe transport for keys ([#198](https://github.com/JustaName-id/jaw-mono/pull/198), [#1](https://github.com/JustaName-id/jaw-mono/issues/1), [#2](https://github.com/JustaName-id/jaw-mono/issues/2), [#7](https://github.com/JustaName-id/jaw-mono/issues/7), [#5](https://github.com/JustaName-id/jaw-mono/issues/5), [#6](https://github.com/JustaName-id/jaw-mono/issues/6))

### ⚠️  Breaking Changes

- integrators upgrading without setting transportMode

### ❤️ Thank You

- Mariano Aguero @mariano-aguero

## 0.4.5 (2026-06-16)

### 🩹 Fixes

- listener accumulation no timeout config ([#199](https://github.com/JustaName-id/jaw-mono/pull/199))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 0.4.4 (2026-06-15)

### 🩹 Fixes

- polygon support ([#197](https://github.com/JustaName-id/jaw-mono/pull/197))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.4.3 (2026-06-11)

### 🩹 Fixes

- phishing host injection in SIWE ([#189](https://github.com/JustaName-id/jaw-mono/pull/189))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 0.4.2 (2026-06-04)

### 🩹 Fixes

- **core:** new npm token ([eabc965](https://github.com/JustaName-id/jaw-mono/commit/eabc965))

### ❤️ Thank You

- anthony @anthony23991

## 0.4.1 (2026-06-04)

### 🩹 Fixes

- **core:** add support for arc testnet ([#177](https://github.com/JustaName-id/jaw-mono/pull/177))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.4.0 (2026-05-08)

### 🚀 Features

- **core:** add React Native passkey adapter support for Account class ([#120](https://github.com/JustaName-id/jaw-mono/pull/120), [#133](https://github.com/JustaName-id/jaw-mono/issues/133))

### ❤️ Thank You

- Anthony Khoury @anthony23991

## 0.3.0 (2026-05-05)

### 🚀 Features

- **cli:** added auto mode ([#164](https://github.com/JustaName-id/jaw-mono/pull/164), [#175](https://github.com/JustaName-id/jaw-mono/issues/175))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 0.2.8 (2026-04-28)

### 🩹 Fixes

- **core:** erc20 gas override issue ([#174](https://github.com/JustaName-id/jaw-mono/pull/174))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.2.7 (2026-04-27)

### 🩹 Fixes

- **core:** added MIT license ([#171](https://github.com/JustaName-id/jaw-mono/pull/171))

### ❤️ Thank You

- Anthony Khoury @anthony23991

## 0.2.6 (2026-04-27)

### 🩹 Fixes

- **core:** erc20 gas estimation with permissionId ([#172](https://github.com/JustaName-id/jaw-mono/pull/172))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 0.2.5 (2026-04-25)

### 🩹 Fixes

- **core:** remove 80% discount ([#169](https://github.com/JustaName-id/jaw-mono/pull/169))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.2.4 (2026-04-22)

### 🩹 Fixes

- **core:** add gnosis support: ([#168](https://github.com/JustaName-id/jaw-mono/pull/168))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.2.3 (2026-04-13)

### 🩹 Fixes

- **core:** allow signer to pass other smart account address ([#163](https://github.com/JustaName-id/jaw-mono/pull/163))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.2.2 (2026-04-07)

### 🩹 Fixes

- **ui:** add theme configuration system for SDK dialogs ([#159](https://github.com/JustaName-id/jaw-mono/pull/159))

### ❤️ Thank You

- Anthony Khoury @anthony23991

## 0.2.1 (2026-04-06)

### 🩹 Fixes

- dos chain support ([#160](https://github.com/JustaName-id/jaw-mono/pull/160))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.2.0 (2026-03-26)

### 🚀 Features

- **core:** add EIP-7702 account layer — delegation, authorization, a… ([#150](https://github.com/JustaName-id/jaw-mono/pull/150))

### ❤️ Thank You

- AngeloAyranji @AngeloAyranji

## 0.1.5 (2026-03-26)

### 🩹 Fixes

- **core:** flare support ([#157](https://github.com/JustaName-id/jaw-mono/pull/157))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.1.4 (2026-03-24)

### 🩹 Fixes

- **core:** align dependency versions ([#156](https://github.com/JustaName-id/jaw-mono/pull/156))

### ❤️ Thank You

- Anthony Khoury @anthony23991

## 0.1.3 (2026-03-13)

### 🩹 Fixes

- **cli:** use fresh bridge per MCP tool call instead of caching ([#146](https://github.com/JustaName-id/jaw-mono/pull/146))

### ❤️ Thank You

- AngeloAyranji @AngeloAyranji

## 0.1.2 (2026-03-10)

### 🩹 Fixes

- **cli, core:** add @jaw.id/cli package with MCP server and browser auth ([#136](https://github.com/JustaName-id/jaw-mono/pull/136), [#134](https://github.com/JustaName-id/jaw-mono/issues/134))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.1.1 (2026-03-04)

### 🩹 Fixes

- cached wallet response ([#131](https://github.com/JustaName-id/jaw-mono/pull/131))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 0.1.0 (2026-03-03)

### 🚀 Features

- beta release ([#128](https://github.com/JustaName-id/jaw-mono/pull/128))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.0.7 (2026-02-27)

### 🩹 Fixes

- **core:** add celo mainnet + sepolia ([#126](https://github.com/JustaName-id/jaw-mono/pull/126))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.0.6 (2026-02-26)

### 🩹 Fixes

- **core:** update signTypedData to use hash signing ([#125](https://github.com/JustaName-id/jaw-mono/pull/125))

### ❤️ Thank You

- Leo Franklin @LeoFranklin015

## 0.0.5 (2026-02-24)

### 🩹 Fixes

- **core:** revert to hash signing ([#122](https://github.com/JustaName-id/jaw-mono/pull/122))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.0.4 (2026-02-24)

### 🩹 Fixes

- **core:** sign typed data instead of hash ([#121](https://github.com/JustaName-id/jaw-mono/pull/121))

### ❤️ Thank You

- Ghadi @Ghadi8

## 0.0.3 (2026-02-20)

### 🩹 Fixes

- **repo:** fixed commonjs warning ([#113](https://github.com/JustaName-id/jaw-mono/pull/113))

### ❤️ Thank You

- Anthony Khoury @anthony23991

## 0.0.2 (2026-02-19)

### 🩹 Fixes

- **core,ui,wagmi:** updated README.mds ([#112](https://github.com/JustaName-id/jaw-mono/pull/112))

### ❤️ Thank You

- Ghadi @Ghadi8