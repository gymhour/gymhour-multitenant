import './SupportWhatsAppButton.css';
import { useLocation } from 'react-router-dom';
import { FaWhatsapp } from 'react-icons/fa';
import { supportWhatsAppLink } from '../../../utils/supportWhatsApp';
import { isKioskPath } from '../../../utils/kioskPaths';

const SUPPORT_MESSAGE = '¡Hola! Necesito ayuda con Gymhour.';

const SupportWhatsAppButton = () => {
    const { pathname } = useLocation();
    if (isKioskPath(pathname)) return null;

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
