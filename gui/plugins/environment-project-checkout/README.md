# Project checkout

Bundled environment provider (`project-checkout`) that runs threads directly in a project's checkout on an enrolled machine.

Select it through the environment picker or `room-cli thread spawn --environment-provider project-checkout`. Use `room-cli environment providers --json` for its inputs and availability.

- **Server (`server.ts`):** validates foreign-environment ownership, live-thread conflicts, and branch-switch blockers, then claims the path and coordinates host attachment with a 60 s initial stall guard.
- **Host (`host.ts`, `host/git-checkout.ts`):** inspects the checkout in a single pass using full Git ref names (`refs/heads/...`), acquires the checkout mutation lock, and switches or creates branches.
- **UI (`app.tsx`):** renders the branch picker and reports ready/blocked status using the shared policy in `switch-policy.ts`.
- **Removal:** leaves the checkout on disk untouched.
