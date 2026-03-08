#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "请使用 root 或 sudo 运行此脚本。"
  exit 1
fi

if [[ ! -f /etc/os-release ]]; then
  echo "无法识别系统：缺少 /etc/os-release"
  exit 1
fi

source /etc/os-release
ID_LIKE="${ID_LIKE:-}"

log() {
  echo "[cicd-docker-install] $*"
}

install_on_debian_like() {
  log "检测到 Debian/Ubuntu 系列，开始安装 Docker..."
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg lsb-release
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/${ID}/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc

  echo \
    "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} \
    $(. /etc/os-release && echo "${VERSION_CODENAME}") stable" \
    >/etc/apt/sources.list.d/docker.list

  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
}

install_on_rhel_like() {
  log "检测到 RHEL/CentOS/Fedora 系列，开始安装 Docker..."
  if command -v dnf >/dev/null 2>&1; then
    dnf -y install dnf-plugins-core
    dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo
    dnf -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  else
    yum -y install yum-utils
    yum-config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo
    yum -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  fi
}

case "${ID}" in
  ubuntu|debian)
    install_on_debian_like
    ;;
  centos|rhel|rocky|almalinux|fedora)
    install_on_rhel_like
    ;;
  *)
    if [[ "${ID_LIKE}" == *"debian"* ]]; then
      install_on_debian_like
    elif [[ "${ID_LIKE}" == *"rhel"* || "${ID_LIKE}" == *"fedora"* ]]; then
      install_on_rhel_like
    else
      echo "暂不支持该发行版：ID=${ID}, ID_LIKE=${ID_LIKE}"
      exit 1
    fi
    ;;
esac

systemctl enable --now docker

if ! getent group docker >/dev/null 2>&1; then
  groupadd docker
fi

TARGET_USER="${SUDO_USER:-}"
if [[ -n "${TARGET_USER}" && "${TARGET_USER}" != "root" ]]; then
  usermod -aG docker "${TARGET_USER}"
  log "已将用户 ${TARGET_USER} 加入 docker 组（需重新登录生效）。"
fi

log "安装完成。版本信息："
docker --version || true
docker compose version || true
