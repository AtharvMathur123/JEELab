FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONNOUSERSITE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HOME=/tmp \
    TMPDIR=/tmp \
    MPLCONFIGDIR=/tmp \
    PYTEST_ADDOPTS="-o cache_dir=/tmp/pytest_cache"

# Ensure no download/VCS tools (curl, wget, git) are present in the sandbox image.
RUN set -eux; \
    apt-get purge -y --auto-remove curl wget git openssh-client 2>/dev/null || true; \
    rm -rf /var/lib/apt/lists/*; \
    ! command -v curl; \
    ! command -v wget; \
    ! command -v git; \
    groupadd -r sandbox; \
    useradd -r -g sandbox -d /tmp -s /usr/sbin/nologin sandbox

WORKDIR /app

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY runner.py validators.py diagram_svg.py /app/
COPY tests /app/tests

RUN chown -R root:root /app && chmod -R a+rX,go-w /app

USER sandbox

CMD ["python", "/app/runner.py"]
