#!/usr/bin/env bash
set -e

claude plugin marketplace update neighbors-marketplace
claude plugin update --scope project neighbors@neighbors-marketplace
claude plugin update --scope project neighbors-channel@neighbors-marketplace
