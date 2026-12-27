import React from 'react';
import { fullDate, STAGE_LABELS, subscriptionDetail } from './crmFormat';

export function Avatar({ label }) {
  return <span className="crm-avatar" data-color={label.color} aria-hidden="true">{label.name.slice(0, 1).toUpperCase()}</span>;
}
export function Tag({ label }) {
  return <span className="crm-tag"><i className="crm-dot" data-color={label.color} aria-hidden="true" /><span>{label.name}</span></span>;
}

export function Subscription({ value }) {
  const detail = subscriptionDetail(value);
  return <span className="crm-stage" data-stage={value.stage} title={value.endsAt ? fullDate(value.endsAt) : undefined}>
    <span><i className="crm-dot" />{STAGE_LABELS[value.stage]}</span>
    {detail.text && <small className={detail.urgent ? 'is-urgent' : ''}>{detail.text}</small>}
  </span>;
}
