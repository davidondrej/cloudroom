# Upstream decisions

Append-only. Written by `automations/scripts/ledger.sh mark`.

Format: `- YYYY-MM-DD \`<full sha>\` take|skip|mod — reason`.

`take` records approval; `go` then turns approved items into commits on
`sync/upstream`. `skip` records the reason and the item is never asked again.
`mod` records the owner's constraint for apply.
