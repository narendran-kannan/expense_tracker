import { NextRequest, NextResponse } from "next/server";

export function middleware(request: NextRequest) {
  const token =
    request.cookies.get("authjs.session-token")?.value ||
    request.cookies.get("__Secure-authjs.session-token")?.value;

  if (!token) {
    const loginUrl = new URL("/login", request.url);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/((?!login|api/auth|api/process-emails|api/process-month-fixes|api/seed|api/v1|api/mcp|api/oauth|\\.well-known|_next/static|_next/image|favicon.ico|manifest.json|sw.js|icons/).*)",
  ],
};
