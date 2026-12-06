"""Firebase Admin commands. Use an operator identity via Application Default Credentials."""
import argparse
import hashlib
import json
import os
import re
import secrets
from pathlib import Path


ROLES = ("viewer", "analyst", "admin")


def initialize(project):
    import firebase_admin
    from google.auth.credentials import AnonymousCredentials

    auth_emulator = os.environ.get("FIREBASE_AUTH_EMULATOR_HOST")
    firestore_emulator = os.environ.get("FIRESTORE_EMULATOR_HOST")
    if project.startswith("demo-") != bool(auth_emulator or firestore_emulator):
        raise SystemExit("Use emulators only with demo projects, and demo projects only with emulators.")

    class EmulatorCredentials(firebase_admin.credentials.Base):
        def get_credential(self):
            return AnonymousCredentials()

    return firebase_admin.initialize_app(
        EmulatorCredentials() if firestore_emulator or auth_emulator else None,
        options={"projectId": project},
    )


def role_token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def publish_role_tokens(db, token_file):
    # Save the originals privately before publishing digests so a failed
    # registration can be retried with the same credentials.
    if not token_file.exists():
        tokens = {role: f"{role}.{secrets.token_urlsafe(32)}" for role in ROLES}
        descriptor = os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w") as output:
            json.dump(tokens, output, indent=2)
            output.write("\n")
    if token_file.is_symlink() or token_file.stat().st_mode & 0o077:
        raise ValueError("Use a private role token file with permissions 0600.")
    tokens = json.loads(token_file.read_text())
    register_role_tokens(db, tokens)


def read_role_token_env(path):
    from dotenv import dotenv_values

    if path.is_symlink() or path.stat().st_mode & 0o077:
        raise ValueError("Use a private environment file with permissions 0600.")
    env = dotenv_values(path, interpolate=False)
    return {role: env.get(f"{role.upper()}_TOKEN") for role in ROLES}


def register_role_tokens(db, tokens):
    if set(tokens) != set(ROLES) or any(
        not isinstance(token, str) or not re.fullmatch(rf"(?:{role}\.)?[A-Za-z0-9_-]{{43}}", token)
        for role, token in tokens.items()
    ) or len(set(tokens.values())) != len(ROLES):
        raise ValueError("Supply three distinct, valid role tokens.")
    from firebase_admin import firestore

    references = {role: db.collection("roleTokens").document(role_token_hash(token)) for role, token in tokens.items()}

    @firestore.transactional
    def register(transaction):
        for role, ref in references.items():
            existing = ref.get(transaction=transaction)
            if existing.exists and existing.get("role") != role:
                raise ValueError("A supplied token is already registered to another role.")
        for role, ref in references.items():
            transaction.set(ref, {"role": role})

    register(db.transaction())


def main():
    from firebase_admin import firestore

    parser = argparse.ArgumentParser()
    parser.add_argument("--project", required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--token-file", type=Path)
    source.add_argument("--token-env", type=Path, help="Use the existing Viewer, Analyst, and Admin tokens from a private env file.")
    args = parser.parse_args()
    db = firestore.client(initialize(args.project))
    if args.token_env:
        register_role_tokens(db, read_role_token_env(args.token_env))
    else:
        publish_role_tokens(db, args.token_file)
    print(f"Registered role tokens in {args.project}.")


if __name__ == "__main__":
    main()
