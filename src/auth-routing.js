export function getLandingPathForRole(role) {
  if (role === 'ADMIN') return '/admin/dashboard'
  if (role === 'DOCTOR') return '/doctor/dashboard'
  return '/appointments'
}
