import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import api from '@/lib/api'
import type { User } from '@/types'
import { authClient, authDeviceName, clearAuthToken, getAuthToken, setAuthToken } from '@/lib/authStorage'

type AuthContextValue = {
  user: User | null
  loading: boolean
  login: (username: string, password: string) => Promise<{ user: User; landingPath: string }>
  logout: () => Promise<void>
  refreshUser: () => Promise<User | null>
  hasPermission: (permission: string) => boolean
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)

  const loadUser = useCallback(async (opts?: { silent?: boolean }) => {
    const token = getAuthToken()
    if (!token) {
      setUser(null)
      if (!opts?.silent) setLoading(false)
      return null
    }

    try {
      const { data } = await api.get('/auth/me')
      const next = data.user as User
      setUser(next)
      return next
    } catch {
      clearAuthToken()
      setUser(null)
      return null
    } finally {
      if (!opts?.silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadUser()
  }, [loadUser])

  // Pick up role/permission changes without forcing a full re-login.
  useEffect(() => {
    const onFocus = () => {
      if (!getAuthToken()) return
      void loadUser({ silent: true })
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') onFocus()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [loadUser])

  const login = useCallback(async (username: string, password: string) => {
    const { data } = await api.post('/auth/login', {
      username,
      password,
      client: authClient(),
      device_name: authDeviceName(),
    })
    setAuthToken(data.token)
    const authenticatedUser = data.user as User
    setUser(authenticatedUser)
    return { user: authenticatedUser, landingPath: data.landing_path as string }
  }, [])

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout')
    } catch {
      // ignore
    }
    clearAuthToken()
    setUser(null)
  }, [])

  const refreshUser = useCallback(async () => loadUser({ silent: true }), [loadUser])

  const hasPermission = useCallback(
    (permission: string) => {
      if (!user) return false
      // Permissions are authoritative — even elevated roles must hold capital/profits grants.
      return user.permissions.includes(permission)
    },
    [user],
  )

  const value = useMemo(
    () => ({ user, loading, login, logout, refreshUser, hasPermission }),
    [user, loading, login, logout, refreshUser, hasPermission],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
