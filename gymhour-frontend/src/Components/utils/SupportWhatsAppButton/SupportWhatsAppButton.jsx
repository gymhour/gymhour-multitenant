import './SupportWhatsAppButton.css';
import { useLocation } from 'react-router-dom';
import { FaWhatsapp } from 'react-icons/fa';
import { supportWhatsAppLink } from '../../../utils/supportWhatsApp';

const SUPPORT_MESSAGE = '¡Hola! Necesito ayuda con Gymhour.';

// Pantallas tipo kiosco donde el botón no debe mostrarse.
const HIDDEN_PATHS = [/\/ingreso\/?$/];

const SupportWhatsAppButton = () => {
    const { pathname } = useLocation();
    if (HIDDEN_PATHS.some((pattern) => pattern.test(pathname))) return null;

    const href = supportWhatsAppLink(SUPPORT_MESSAGE);

    return (
        <a
            className="support-wa-button"
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Contactar a soporte por WhatsApp"
            title="Soporte por WhatsApp"
        >
            <FaWhatsapp className="support-wa-icon" aria-hidden="true" />
            <span className="support-wa-text">
                <span className="support-wa-label">¿Necesitás ayuda?</span>
                <span className="support-wa-title">Soporte</span>
            </span>
        </a>
    );
};

export default SupportWhatsAppButton;
