Rewrote the page into an operator playbook at `skills/reverse-engineering/references/windows-exception-driven-control-flow.md` (230 lines).

Structure:
- **Map the exception surface before stepping** — triage commands, VEH/SEH/`.pdata` location table, x86-vs-x64 guardrail on `!exchain`.
- **Exception dispatch: who sees the fault first** — first-chance/last-chance table, `sxe`/`gn` setup, warning that debugger consumption changes behavior.
- **VEH as hidden dispatch** — registration order, `EXCEPTION_CONTINUE_SEARCH` vs `EXCEPTION_CONTINUE_EXECUTION`, reading `ContextRecord` for the hidden edges.
- **Turn a deliberate fault into a control-flow edge** — verbatim `xor ecx,ecx` / `div ecx` payload and the handler snippet with `Rip`/`Eip` split.
- **Redirect an intentional INT3 / __debugbreak** — `EXCEPTION_BREAKPOINT`, why a blind `Rip` increment fails.
- **Trap Flag as a debugger-dependent gate** — verbatim `pushfq`/`or qword ptr [rsp],100h`/`popfq`, `STATUS_SINGLE_STEP`, TF vs hardware-breakpoint disambiguation, `sxe`/`sxd`/`sxi`.
- **Recover a fault-driven page materializer** — `sxe 80000001`, `sxe av`, `.exr -1`, `!vprot`, `gn`, byte dump comparison, `ExceptionInformation[1]` vs `ExceptionAddress`, retry-not-advance rule, one-shot `PAGE_GUARD` caveat, `.cache flush`.
- **Exception-record field cheat sheet** and **debugger command reference** tables.

Payloads and commands kept verbatim in fenced blocks; prose, citations, and reference links dropped. `skills-contract` test passes.
