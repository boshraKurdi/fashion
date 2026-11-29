import assert from "node:assert/strict";
import test from "node:test";
import {
  changePasswordSchema,
  loginSchema,
  registerSchema,
  verificationEmailSchema,
  verifyEmailSchema,
} from "./auth.validation.js";
import { getLoginUser } from "./auth.service.js";

const strongPassword = "FashionPass1!";

test("registration rejects privilege fields", () => {
  const result = registerSchema.safeParse({
    name: "Test Customer",
    email: "CUSTOMER@example.com",
    password: strongPassword,
    passwordConfirmation: strongPassword,
    role: "ADMIN",
  });

  assert.equal(result.success, false);
});

test("registration accepts a customer and normalizes email", () => {
  const result = registerSchema.safeParse({
    name: "Test Customer",
    email: "CUSTOMER@example.com",
    phone: "+1 555 0100",
    password: strongPassword,
    passwordConfirmation: strongPassword,
  });

  assert.equal(result.success, true);
  if (result.success) {
    assert.equal(result.data.email, "customer@example.com");
  }
});

test("registration rejects weak or mismatched passwords", () => {
  assert.equal(registerSchema.safeParse({
    name: "Test Customer",
    email: "customer@example.com",
    password: "weak",
    passwordConfirmation: "weak",
  }).success, false);

  assert.equal(registerSchema.safeParse({
    name: "Test Customer",
    email: "customer@example.com",
    password: strongPassword,
    passwordConfirmation: "DifferentPass1!",
  }).success, false);
});

test("login rejects unknown request fields", () => {
  assert.equal(loginSchema.safeParse({
    email: "customer@example.com",
    password: strongPassword,
    role: "ADMIN",
  }).success, false);
});

test("login user includes account status without exposing password fields", () => {
  const userWithPassword = {
    id: "12",
    name: "Test Shop Owner",
    email: "owner@example.com",
    phone: null,
    role: "SHOP_OWNER" as const,
    status: "ACTIVE" as const,
    email_verified_at: new Date("2026-11-28T00:34:07.000Z"),
    password: "password-hash",
  };

  assert.deepEqual(getLoginUser(userWithPassword), {
    id: "12",
    name: "Test Shop Owner",
    email: "owner@example.com",
    phone: null,
    role: "SHOP_OWNER",
    status: "ACTIVE",
    email_verified_at: new Date("2026-11-28T00:34:07.000Z"),
  });
});

test("passwords exceeding bcrypt's UTF-8 byte limit are rejected", () => {
  const result = loginSchema.safeParse({
    email: "customer@example.com",
    password: "é".repeat(37),
  });

  assert.equal(result.success, false);
});

test("password change requires a distinct confirmed strong password", () => {
  assert.equal(changePasswordSchema.safeParse({
    currentPassword: strongPassword,
    newPassword: "AnotherPass2!",
    newPasswordConfirmation: "AnotherPass2!",
  }).success, true);

  assert.equal(changePasswordSchema.safeParse({
    currentPassword: strongPassword,
    newPassword: strongPassword,
    newPasswordConfirmation: strongPassword,
  }).success, false);
});

test("verification requests validate and normalize their inputs", () => {
  assert.deepEqual(verificationEmailSchema.parse({ email: "CUSTOMER@example.com" }), {
    email: "customer@example.com",
  });
  assert.equal(verificationEmailSchema.safeParse({ email: "not-an-email" }).success, false);
  assert.deepEqual(verifyEmailSchema.parse({ email: "CUSTOMER@example.com", code: "004201" }), {
    email: "customer@example.com",
    code: "004201",
  });
  assert.equal(verifyEmailSchema.safeParse({ email: "customer@example.com", code: "12345" }).success, false);
  assert.equal(verifyEmailSchema.safeParse({ email: "customer@example.com", code: "1234567" }).success, false);
});
