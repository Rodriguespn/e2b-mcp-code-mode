Set up a small demo in my e2b account that I can then look at in the dashboard.

1. Create three sandboxes from the `base` template. Tag each one with metadata so they're easy to recognize — give them a shared label like `project: mcp-demo` plus a per-sandbox `role` of `web`, `worker`, and `db`.
2. Give them a generous timeout (around 15 minutes) so they stay alive long enough for me to inspect them.
3. Then pause the `db` one, and leave the other two running.
4. Report a table of what you created: each sandbox's ID, its role, its state (running/paused), and its expiry time — and tell me exactly what metadata to filter on in the dashboard to find them.

Don't delete anything — I want to inspect it myself. At the end, give me the cleanup step I can run later to remove them all.
