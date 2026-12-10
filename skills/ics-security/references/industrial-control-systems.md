# Industrial Control Systems Field Playbook

Scope: SCADA, DCS, PLC, and refrigeration supervisory controllers. Treat every technique below as needing an approved test plan with safety constraints, maintenance windows, recovery steps, and stop conditions.

## Preconditions and safety gates

| Gate | Requirement |
|---|---|
| Authorization | Written scope listing site, process, and permitted hosts. |
| Process owner | On-site contact able to halt the physical process. |
| Test window | Defined start/stop times and abort procedure. |
| Recovery | Known-good config backup for any device you write to. |
| Stop conditions | Thresholds (e.g., temperature deviation, alarm storms) that end testing immediately. |
| Data handling | Screenshots/logs of process data may be sensitive; store per engagement rules. |

Never treat a live OT target as a proof-of-concept environment. A valid control change can damage equipment, release hazardous material, or injure people.

## Passive discovery before active testing

**When to use:** Always, as phase 1 of every engagement.

1. Collect engineering documentation: network diagrams, cabinet layouts, I/O lists, vendor model/firmware tables, maintenance logs.
2. Map system boundaries: where IT network meets OT network, DMZs, jump hosts, remote-access gateways.
3. Enumerate trust relationships: which hosts reach which controllers, over which ports, with which credentials.
4. Build an asset inventory with structured fields (`asset`, `product`, `version`, `banner`, `role`, `site`) so that a device type discovered at one site is not assumed to match another.
5. Note process-criticality per asset: which controller, if manipulated, causes immediate physical change.
6. Prefer passive collection (switch SPAN, existing logs, controller captures, engineering station traffic) over scanning.
7. Only after the above, define an active scan scope that excludes safety-critical ranges per the plan.

Do not assume the architecture of one site applies to another: the same device model can perform different functions across deployments.

## Protocol entry points

**When to use:** After topology mapping shows the protocol actually in use; test the service only as listed in scope.

| Protocol | Target | Typical entry surface | Notes |
|---|---|---|---|
| Modbus TCP | PLCs, RTUs, meters | TCP/502, unit IDs, function codes | No authentication; covers TCP and serial variants, function codes, and register access |
| OPC UA | SCADA/DCS servers, clients | TCP/4840, endpoints `/discovery`, security policy `None` | Certificate trust and session/anonymous mode are the usual findings |
| BACnet | Building automation controllers | UDP/47808, device instance numbers | Read/write property access and object enumeration on building networks |

1. Confirm the protocol from captured traffic or device documentation before sending frames.
2. Enumerate only devices and object IDs enumerated in scope.
3. Prefer read-only function codes / read property services first.
4. Record each register, tag, or property you touch, with its pre-change value.
5. Write access only under the approved plan; expect no rollback on some controllers.

## Date-derived maintenance-code login on supervisory refrigeration managers

**When to use:** Target is a Danfoss system manager that coordinates compressors and case controllers (SM800, SC255, AK-SM 800A family). Access to the manager's web interface grants configuration distribution to subordinate devices, so treat the manager as a high-impact pivot, not a single thermostat.

**Preconditions:**
- Exact model and firmware confirmed. Attribute names differ between generations; the older `eds_only` / `quantum_only` names must not be assumed on the AK-SM 800A, where the corresponding path is exposed as `getauth`.
- The affected implementation is present. A date response alone does **not** prove the alternate login exists, and it does not prove a session was obtained.
- The controller's date is correct and reachable; codes are derived from it.

### Step 1 — read the device date unauthenticated

```
curl -k -d ' ' https:// /xml.cgi
```

Fill in the scheme, host, and path for the target.

1. Request `xml.cgi` with the `read_date_time` action.
2. If the response carries the controller date/time, record it — it is the seed for the maintenance code and is itself an unauthenticated information disclosure.
3. If the request returns an auth challenge or nothing, move to Step 3 before assuming the alternate path is absent.

### Step 2 — trace the authorization path in firmware

1. Locate the request handler `xml_load_file` and the authorization routine `check_authorize`.
2. Confirm the dispatch reaches `check_code_of_day` via the trigger attributes for your model.
3. Recover the date-derivation algorithm from firmware.
4. Implement the derivation locally; the code contains no device-specific secret, so one recovered algorithm yields date-valid credentials for every device running the same affected implementation.
5. Verify the derived value by attempting login against one device in scope; do not spray it broadly without approval.

### Step 3 — validate the alternate login path

1. On the AK-SM 800A, exercise the `getauth` path and determine the trigger attributes for that platform from device responses rather than assumption.
2. On SM800/SC255, exercise the `eds_only` / `quantum_only` attributes.
3. Record the response for each: attribute accepted, code required, session issued.
4. Confirm session establishment and enumerate privileges available to the session before touching any configuration.

### Step 4 — validate and restore

1. Work on a device in an approved lab, or with the operator's process-safety plan and a maintenance window.
2. Record the date, the derived code, and the model/firmware used.
3. Revert or rebuild any modified state from backup before leaving the site.

## Bulk configuration distribution and defrost-heater abuse

**When to use:** Administrative access to a system manager that maps subordinate case controllers. Physical-process hazard — schedule with the operator; do not treat as a live PoC.

**Preconditions:**
- Authenticated administrative session on the manager.
- Configuration-distribution function confirmed to push to multiple mapped case controllers.
- Case controller type and defrost configuration schema known for the target.

**Physical model:**

| Control | Effect |
|---|---|
| Case setpoint | Warms a cabinet only toward room temperature; cannot exceed ambient |
| Defrost cycle | Stops cooling and energizes the electric evaporator defrost heater until a sensor or timer ends the cycle |
| Defrost method / schedule / termination temperature / time limit | Set so the heater stays energized instead of terminating |
| Alarm suppression at the manager | Hides the resulting process deviation across the estate |

1. Enumerate the manager's mapped case controllers and record how many are reachable via the distribution function.
2. Pull the current defrost configuration for one case controller as a baseline.
3. Modify the defrost method/schedule/termination temperature/time limit on a single case controller in an approved lab or with an operator-supervised window.
4. Verify the heater remains energized past the normal cycle end.
5. Push the modified configuration to the mapped set via the distribution function and confirm the change propagated and that associated alarms were suppressed.
6. Restore all original defrost parameters from backup and confirm restoration on every mapped case controller.

**Preconditions and limits:**
- Thermal cut-outs may be present and may limit heater operation, but continuous duty can still overheat a pre-existing weak electrical connection. Treat this as an equipment-damage path.
- Do not execute this on a live production site without the process-safety plan, a maintenance window, and on-site operator presence.

## Compensating controls where patching is constrained

**When to use:** Legacy OS, unpatchable firmware, or protocol with no authentication/encryption (common in OT due to long equipment lifecycles and vendor maintenance windows).

1. Compensate with network segmentation between IT and OT, with the controllers reachable only through defined paths.
2. Enforce allow-lists on the management interface rather than relying on credential strength.
3. Monitor the controller web interface, Modbus/OPC UA/BACnet traffic, and config-distribution events for change.
4. Track firmware and OS inventory so the "same affected implementation" set stays bounded.
5. Record accepted risk explicitly where a fix cannot be scheduled; do not close the finding silently.
