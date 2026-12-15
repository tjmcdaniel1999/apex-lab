# APEX LAB

A personal dashboard that reads a WHOOP 4.0 strap directly over Bluetooth from the browser
(Web Bluetooth — on iPhone use the **Bluefy** browser). No account, no server: all health
data is stored only on the device (IndexedDB). Use **Export backup** to save a copy.

- Read-only: the code can only send SET_CLOCK, BROADCAST_HR, HISTORICAL and HISTORICAL_ACK;
  erase (0x19) and reboot (0x1D) are hard-blocked in `apex-core.js`.
- Metrics (sleep, HRV, strain, recovery, readiness, beta skin temperature) are estimates.
- Not affiliated with WHOOP.
