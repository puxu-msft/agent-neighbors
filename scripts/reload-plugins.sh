#!/usr/bin/env bash
set -eou pipefail

claude plugin marketplace update neighbors-marketplace
claude plugin update --scope project neighbors@neighbors-marketplace
