$ gh api repos/cedar-policy/cedar-spec --jq "{full_name, description, html_url}"
{"description":"Definitional implementation of Cedar language and utilities for DRT","full_name":"cedar-policy/cedar-spec","html_url":"https://github.com/cedar-policy/cedar-spec"}
$ gh api repos/cedar-policy/cedar-spec/readme --jq .content | base64 -d | grep -n -i -E "lean|differential|DRT|fuzz|verification-guided|arxiv|paper"
3:This repository contains the formalization of Cedar and infrastructure for performing differential randomized testing (DRT) between the formalization and Rust production implementation available in [`cedar`](https://github.com/cedar-policy/cedar).
7:* [How we built Cedar with automated reasoning and differential testing](https://www.amazon.science/blog/how-we-built-cedar-with-automated-reasoning-and-differential-testing)
8:* [Lean Into Verified Software Development](https://aws.amazon.com/blogs/opensource/lean-into-verified-software-development/)
12:* [`cedar-lean`](./cedar-lean) contains the Lean formalization of, and proofs about, Cedar.
13:* [`cedar-drt`](./cedar-drt) contains code for fuzzing, property-based testing, and differential testing of Cedar.
20:### Lean formalization and proofs
22:* Install Lean, following the instructions [here](https://leanprover.github.io/lean4/doc/setup.html).
23:* `cd cedar-lean`
24:* `source ../cedar-drt/set_env_vars.sh` (only required if running on AL2)
28:### DRT framework
30:The simplest way to build our DRT framework is to use the included Dockerfile:
33:docker build . -t cedar_drt # ~10 minutes
34:docker run --rm -it cedar_drt
39:* Install Lean, following the instructions above.
41:* `source cedar-drt/set_env_vars.sh`
42:* `cd cedar-lean && ../cedar-drt/build_lean_lib.sh`
43:* `cd ../cedar-drt && cargo build`
49:To run DRT:
53:* `cargo fuzz run -s none <target>`.
55:List the available fuzz targets with `cargo fuzz list`.
56:Available targets are described in the README in the `cedar-drt` directory.
57:That README also explains how to debug build failures, and how to save DRT-generated tests.
59:Additional commands available with `cargo fuzz help`.
63:To work with `cedar-drt` in VSCode, copy the recommended settings into place:
69:Then add the `LEAN_LIB_DIR` environment variable so rust-analyzer can find the Lean installation. Run `source set_env_vars.sh && echo $LEAN_LIB_DIR`, then add the following to your `.vscode/settings.json`:
