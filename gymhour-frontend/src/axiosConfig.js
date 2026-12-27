import axios from 'axios';
import { jwtDecode } from 'jwt-decode';
import CLIENT_SETUP from './setup';
import { reportRequestError } from './signal/reporter';

// Se configura en setup.js o mediante REACT_APP_API_URL en el hosting.
const BASE_URL = CLIENT_SETUP.apiUrl;

// Cliente para login / register / cambiar contraseña (sin token)
export const authClient = axios.create({
  baseURL: BASE_URL,
});

authClient.interceptors.response.use(res => res, err => {
  reportRequestError(err);
  return Promise.reject(err);
});

// Cliente general con interceptor de token
const apiClient = axios.create({
  baseURL: BASE_URL,
});

apiClient.interceptors.request.use(config => {
  const token = localStorage.getItem('token');
  if (token) {
    try {
      const { exp } = jwtDecode(token);
      if (Date.now() >= exp * 1000) {
        // token expirado: limpia y redirige
        localStorage.removeItem('token');
        window.location.href = '/';
        // cancelar la petición
        return Promise.reject(new axios.Cancel('Token expirado'));
      }
      config.headers.Authorization = `Bearer ${token}`;
    } catch {
      localStorage.removeItem('token');
      window.location.href = '/';
      return Promise.reject(new axios.Cancel('Token inválido'));
    }
  }
  return config;
}, error => Promise.reject(error));

apiClient.interceptors.response.use(
  res => res,
  err => {
    // Va primero: después de un 401 se borra el token y se pierde de quién era la sesión.
    reportRequestError(err, { session: true });
    if (err.response?.status === 401) {
      localStorage.removeItem('token');
      window.location.href = '/';
    }
    if (err.response?.status === 403 && err.response?.data?.code === 'SUBSCRIPTION_REQUIRED') {
      window.dispatchEvent(new Event('gymhour:subscription-required'));
    }
    return Promise.reject(err);
  }
);

export default apiClient;
