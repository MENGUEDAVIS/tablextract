# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security vulnerability. Use [GitHub private vulnerability reporting](https://github.com/context-dot-dev/tablextract/security/advisories/new) and include the package version, Node.js version, a minimal reproduction, impact, and any relevant mitigations. Remove credentials, tokens, private URLs, and sensitive documents from the report.

If private reporting is unavailable, do not post exploit details publicly; use GitHub's repository contact options to ask a maintainer how to report safely.

## Scope and expectations

Tablextract parses untrusted HTML and text-based PDFs. Treat it as a library component, not a security sandbox: process untrusted inputs with appropriate resource limits and isolation for your environment. The project has not had an independent security audit.

Security fixes are considered for supported releases; support and disclosure timing are determined case by case. Avoid relying on undocumented behavior for security controls.
