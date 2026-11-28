import { createContext, useContext, useState, useCallback } from 'react'
import Cookies from 'js-cookie'

const AuthContext = createContext(null)

function decodeJwtPayload(token) {
  try {
    const base64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(atob(base64))
  } catch {
    return null
  }
}

function isTokenExpired(token) {
  const payload = decodeJwtPayload(token)
  if (!payload?.exp) return true
  return payload.exp * 1000 < Date.now()
}

const ADMIN_STORAGE_KEY = 'pk_admin_token'
const CUSTOMER_STORAGE_KEY = 'pk_customer_token'

export function AuthProvider({ children }) {
  // ADMIN STATE
  const [token, setToken] = useState(() => {
    const stored = localStorage.getItem(ADMIN_STORAGE_KEY)
    if (stored && !isTokenExpired(stored)) return stored
    localStorage.removeItem(ADMIN_STORAGE_KEY)
    return null
  })

  const adminLogin = useCallback((newToken) => {
    localStorage.setItem(ADMIN_STORAGE_KEY, newToken)
    setToken(newToken)
  }, [])

  const adminLogout = useCallback(() => {
    localStorage.removeItem(ADMIN_STORAGE_KEY)
    setToken(null)
  }, [])

  const isAdmin = Boolean(token && !isTokenExpired(token))

  // CUSTOMER STATE
  const [customerToken, setCustomerToken] = useState(() => {
    Cookies.remove('customerEmail') // clean up old unsigned cookie
    const stored = localStorage.getItem(CUSTOMER_STORAGE_KEY)
    if (stored && !isTokenExpired(stored)) return stored
    localStorage.removeItem(CUSTOMER_STORAGE_KEY)
    return null
  })

  const customerLogin = useCallback((newToken) => {
    localStorage.setItem(CUSTOMER_STORAGE_KEY, newToken)
    setCustomerToken(newToken)
  }, [])

  const customerLogout = useCallback(() => {
    localStorage.removeItem(CUSTOMER_STORAGE_KEY)
    Cookies.remove('customerEmail')
    setCustomerToken(null)
  }, [])

  const validCustomer = Boolean(customerToken && !isTokenExpired(customerToken))
  const customerEmail = validCustomer ? decodeJwtPayload(customerToken)?.email ?? null : null
  const isCustomer = Boolean(validCustomer && customerEmail)

  return (
    <AuthContext.Provider value={{
      token, isAdmin, login: adminLogin, logout: adminLogout,
      customerToken, customerEmail, isCustomer, customerLogin, customerLogout,
    }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx
}