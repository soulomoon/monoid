# Shared words and station notice codes (for agents)

- Never change, rename or remove a shipped `station.*` key in `catalog/*/station.json` or `catalog/*/station.refused.json` (its placeholders or its meaning); add a new key instead. Codes are stored in `entries.notice` and sent by older stations, so a changed or removed key makes stored notices fall back to the station's text or be re-said in new words.
