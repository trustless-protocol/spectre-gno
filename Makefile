# One command for the whole stack (devnet/stack.sh): make up, then open http://127.0.0.1:37173.
# The network profile is chosen by SPECTRE_NETWORK (environment or `make up SPECTRE_NETWORK=...`;
# default devnet, the only one the stack runs so far).
.PHONY: up status down
up status down:
	@devnet/stack.sh $@
