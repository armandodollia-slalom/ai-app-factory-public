"""The release path of code verified by Nagini (epic #48, the python pack; docs/ai-pipeline/proven-rules.md).

Nagini's contract functions (Requires, Ensures, Invariant, ...) are statements for the verifier. nagini_contracts 1.3
declares Ensures with @overload only, so calling it when the code runs raises NotImplementedError. Import this module
once, before any verified module (the application's entry point does), and every contract function is a no-op that
returns True when the code runs; Result() and Old() already return None. The verified bodies are unchanged."""
import nagini_contracts.contracts as _contracts


def _holds(*_args, **_kwargs):
    return True


for _name in ('Requires', 'Ensures', 'Exsures', 'Invariant', 'Decreases', 'Assume', 'Assert', 'Refute'):
    setattr(_contracts, _name, _holds)
