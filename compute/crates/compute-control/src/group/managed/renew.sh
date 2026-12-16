#!/bin/sh
# Called under the enrollment delivery lock. A valid host renews itself.
if [ -f installed ] && ! openssl x509 -in /etc/compute/host.pem -noout -checkend 0 >/dev/null 2>&1; then
  openssl verify -CAfile /etc/compute/ca.pem -verify_hostname "$(cat host.name)" cert.pem
  install -d -m 700 /etc/compute/request
  install -m 600 host.key /etc/compute/request/host.key
  install -m 600 cert.pem /etc/compute/request/host.pem.new
  mv /etc/compute/request/host.pem.new /etc/compute/request/host.pem
  systemctl start compute-host-certificate.service
  systemctl start compute-host.service
fi
