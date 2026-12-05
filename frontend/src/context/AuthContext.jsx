import { createContext, useContext, useState, useEffect, useMemo, useCallback } from 'react';
import axios from 'axios';

const AuthContext = createContext(null);

// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => useContext(AuthContext);

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(localStorage.getItem('token'));
  const [loading, setLoading] = useState(true);

  const logout = useCallback(() => {
    localStorage.removeItem('token');
    setToken(null);
    setUser(null);
  }, []);

  // Memoized axios instance configured via VITE_API_URL (no hardcoded localhost in production)
  const api = useMemo(() => {
    const baseURL =
      import.meta.env.VITE_API_URL ||
      (import.meta.env.DEV ? 'http://localhost:5000/api' : '/api');

    if (import.meta.env.PROD && !import.meta.env.VITE_API_URL) {
      console.error('VITE_API_URL is not configured for production build.');
    }

    const instance = axios.create({
      baseURL,
      timeout: 30000,
    });

    instance.interceptors.request.use(
      (config) => {
        const currentToken = localStorage.getItem('token');
        if (currentToken) {
          config.headers.Authorization = `Bearer ${currentToken}`;
        }
        return config;
      },
      (error) => Promise.reject(error)
    );

    instance.interceptors.response.use(
      (response) => response,
      (error) => {
        const status = error.response?.status;
        const url = error.config?.url || '';
        // Auto-logout on invalid/expired token or suspended account on authenticated requests
        if (status === 401 && !url.includes('/auth/login') && !url.includes('/auth/register')) {
          localStorage.removeItem('token');
          setToken(null);
          setUser(null);
        }
        return Promise.reject(error);
      }
    );

    return instance;
  }, []);

  useEffect(() => {
    const initAuth = () => {
      if (token) {
        try {
          const base64Url = token.split('.')[1];
          const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
          const jsonPayload = decodeURIComponent(
            atob(base64)
              .split('')
              .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
              .join('')
          );
          const decoded = JSON.parse(jsonPayload);

          if (decoded.exp * 1000 < Date.now()) {
            console.warn('Token expired. Logging out.');
            logout();
          } else {
            setUser(decoded);
          }
        } catch (error) {
          console.error('Failed to decode token:', error);
          logout();
        }
      } else {
        setUser(null);
      }
      setLoading(false);
    };

    initAuth();
  }, [token, logout]);

  const login = async (email, password) => {
    try {
      const response = await api.post('/auth/login', { email, password });
      const { token: newToken, user: userData } = response.data;

      localStorage.setItem('token', newToken);
      setToken(newToken);
      setUser(userData);
      return { success: true, user: userData };
    } catch (error) {
      const message =
        error.response?.data?.message ||
        (error.code === 'ERR_NETWORK'
          ? 'Unable to reach the server. Please wait a moment and try again.'
          : 'Login failed. Please try again.');
      return { success: false, message };
    }
  };

  const register = async (payload) => {
    try {
      const response = await api.post('/auth/register', payload);
      return { success: true, message: response.data.message };
    } catch (error) {
      const message =
        error.response?.data?.message ||
        (error.code === 'ERR_NETWORK'
          ? 'Unable to reach the server. Please try again.'
          : 'Registration failed. Please try again.');
      return { success: false, message };
    }
  };

  const value = {
    user,
    token,
    loading,
    login,
    register,
    logout,
    api,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
