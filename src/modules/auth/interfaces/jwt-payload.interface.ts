export interface JwtPayload {
  /** User ID */
  sub: string;
  rememberMe?: boolean;
  email: string;
  role: string | null;
}
