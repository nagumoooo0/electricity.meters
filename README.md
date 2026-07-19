# Sera — prepaid electricity for rentals

This is the **engine** (the backend) for your idea: each room has a Tuya breaker,
tenants top up with the owner, and when their kWh runs out the power switches off
automatically. It is built the same way as your Mia backend — Node + Express +
SQLite — so it deploys to Railway exactly like Mia does.

## What it already does
- **Owner login** + **tenant login** (two separate roles, like you asked)
- Reads each Tuya meter, subtracts real usage from a prepaid kWh balance
- Switches the relay **OFF when balance = 0**, back **ON when topped up**
- **Top up by rupiah** → auto-converts to kWh at the room's price
- **Add electricity** directly, per room (Room 1, Room 2, …)
- **Duration control**: extend a tenant by N months; expired rentals auto-switch-off
- Low-balance + out-of-balance status for the "you're running out" warning

## ⚠️ One thing to confirm first (this decides if it works)
Your Tuya device must be a **smart breaker / smart meter with a built-in switch
(relay)** — not a plug that only *measures*. A measuring-only device can show usage
but cannot cut the power. The breakers you want are cheap DIN-rail "Tuya WiFi smart
circuit breaker with metering" units — far below the Rp 2.5 juta PLN meters.
Tell me the exact model you have and I'll set the correct `switch_code` /
`energy_code` for it.

## Deploy (same as Mia)
1. Put this folder in a GitHub repo and connect it to a new Railway service.
2. Add a Railway **Volume** mounted at `/data`.
3. Set environment variables (see `.env.example`): `TUYA_ACCESS_ID`,
   `TUYA_ACCESS_SECRET`, `TUYA_REGION`, and `DB_PATH=/data/power.db`.
4. First run only — create your owner login:
   `POST /api/owner/setup` with `{ "username": "...", "password": "..." }`

It runs fine **without** Tuya keys too, so you can test the logins and dashboard
data before the hardware is wired up.

## What's next (so we don't do too much at once)
- **Step 2:** the Owner dashboard (web) — see every room, top up, extend, add power
- **Step 3:** the Tenant app — the electricity logo + balance + "ran out" alert
- **Step 4:** QRIS auto-payment (needs Midtrans/Xendit — tenant scans, balance
  updates by itself). For now the owner confirms the payment and tops up.

Your live Mia bot is completely separate and is **not touched** by any of this.
