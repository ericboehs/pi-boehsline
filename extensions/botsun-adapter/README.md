# botsun-adapter

Shares footer statuses, todo progress and the message stash with an elected full-mode Botsun core through version 1 of its extension API. No commands or tools. Without that API, including when botsun-owner wins, it does not subscribe to the stores.

The stash group lists the last 50 drafts of a session as previews and pushes, takes or drops one for a phone. Core has checked the phone's signature by then; the adapter never sees the request. `lib/stash-store.ts` stays the only writer. A draft too long for one reply is refused under the store's lock and stays in the stash. A phone that never got its answer can take the same draft again for a week.
