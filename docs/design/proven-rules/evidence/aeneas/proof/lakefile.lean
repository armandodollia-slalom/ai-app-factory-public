import Lake
open Lake DSL

require aeneas from "../../tools/aeneas-dl/aeneas/backends/lean"

package «aeneasproof» where

lean_lib «OrderRules» {}
lean_lib «OrderModel» { globs := #[.submodules `OrderModel] }
@[default_target] lean_lib «Refinement» {}
