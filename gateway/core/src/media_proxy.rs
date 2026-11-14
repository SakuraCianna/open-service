use std::{
    io,
    net::{IpAddr, SocketAddr},
    time::Duration,
};

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
};

pub struct MediaProxy {
    pub url: String,
    task: JoinHandle<()>,
}

impl Drop for MediaProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !(a == 0
                || a == 10
                || a == 127
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192
                    && (b == 168 || (b == 0 && (c == 0 || c == 2)) || (b == 88 && c == 99)))
                || (a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
                || (a == 203 && b == 0 && c == 113))
        }
        IpAddr::V6(ip) => {
            let parts = ip.segments();
            (parts[0] & 0xe000) == 0x2000
                && parts[0] != 0x2002
                && !(parts[0] == 0x2001
                    && (parts[1] == 0
                        || parts[1] == 2
                        || parts[1] == 0x0db8
                        || (parts[1] & 0xfff0) == 0x0010
                        || (parts[1] & 0xfff0) == 0x0020))
        }
    }
}

fn invalid_target() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "媒体下载只允许访问公网 HTTP/HTTPS 地址",
    )
}

pub fn validate_url(value: &str) -> Result<reqwest::Url, io::Error> {
    let url = reqwest::Url::parse(value).map_err(|_| invalid_target())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid_target());
    }
    if let Ok(ip) = url
        .host_str()
        .unwrap_or_default()
        .trim_matches(['[', ']'])
        .parse::<IpAddr>()
    {
        if !is_public_ip(ip) {
            return Err(invalid_target());
        }
    }
    Ok(url)
}

async fn connect_public(host: &str, port: u16) -> io::Result<TcpStream> {
    let host = host.trim_matches(['[', ']']);
    let addresses: Vec<SocketAddr> = tokio::net::lookup_host((host, port)).await?.collect();
    // Validate every answer and connect to the selected address itself, so DNS
    // rebinding cannot change a previously checked destination.
    if addresses.is_empty() || addresses.iter().any(|address| !is_public_ip(address.ip())) {
        return Err(invalid_target());
    }
    let mut last_error = invalid_target();
    for address in addresses {
        match tokio::time::timeout(Duration::from_secs(15), TcpStream::connect(address)).await {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(error)) => last_error = error,
            Err(_) => last_error = io::Error::new(io::ErrorKind::TimedOut, "媒体地址连接超时"),
        }
    }
    Err(last_error)
}

async fn relay(mut client: TcpStream) -> io::Result<()> {
    let mut request = Vec::new();
    let header_end = loop {
        if request.len() >= 32768 {
            return Err(invalid_target());
        }
        let mut buffer = [0u8; 4096];
        let size = tokio::time::timeout(Duration::from_secs(20), client.read(&mut buffer))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "代理请求超时"))??;
        if size == 0 {
            return Ok(());
        }
        request.extend_from_slice(&buffer[..size]);
        if let Some(index) = request.windows(4).position(|part| part == b"\r\n\r\n") {
            break index + 4;
        }
    };
    let header = std::str::from_utf8(&request[..header_end]).map_err(|_| invalid_target())?;
    let mut lines = header.split("\r\n");
    let first_line = lines.next().ok_or_else(invalid_target)?;
    let pieces: Vec<_> = first_line.split_whitespace().collect();
    if pieces.len() != 3 {
        return Err(invalid_target());
    }
    let is_tunnel = pieces[0] == "CONNECT";
    let url = validate_url(&if is_tunnel {
        format!("https://{}/", pieces[1])
    } else {
        pieces[1].to_string()
    })?;
    if (!is_tunnel && url.scheme() != "http")
        || (is_tunnel && (url.path() != "/" || url.query().is_some()))
    {
        return Err(invalid_target());
    }
    let mut upstream = match connect_public(
        url.host_str().ok_or_else(invalid_target)?,
        url.port_or_known_default().ok_or_else(invalid_target)?,
    )
    .await
    {
        Ok(stream) => stream,
        Err(error) => {
            let _ = client
                .write_all(
                    b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                )
                .await;
            return Err(error);
        }
    };
    if is_tunnel {
        client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
    } else {
        let mut target = url.path().to_string();
        if let Some(query) = url.query() {
            target.push('?');
            target.push_str(query);
        }
        let mut forwarded = format!("{} {} HTTP/1.1\r\n", pieces[0], target);
        for line in lines.filter(|line| !line.is_empty()) {
            let Some((name, _)) = line.split_once(':') else {
                return Err(invalid_target());
            };
            if !matches!(
                name.to_ascii_lowercase().as_str(),
                "connection" | "proxy-connection" | "proxy-authorization"
            ) {
                forwarded.push_str(line);
                forwarded.push_str("\r\n");
            }
        }
        forwarded.push_str("Connection: close\r\n\r\n");
        upstream.write_all(forwarded.as_bytes()).await?;
    }
    if request.len() > header_end {
        upstream.write_all(&request[header_end..]).await?;
    }
    tokio::io::copy_bidirectional(&mut client, &mut upstream).await?;
    Ok(())
}

impl MediaProxy {
    pub async fn start() -> io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let task = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            loop {
                tokio::select! {
                    accepted = listener.accept() => match accepted {
                        Ok((stream, _)) => { connections.spawn(async move {
                            let _ = tokio::time::timeout(Duration::from_secs(7200), relay(stream)).await;
                        }); },
                        Err(_) => break,
                    },
                    _ = connections.join_next(), if !connections.is_empty() => {}
                }
            }
        });
        Ok(Self { url, task })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_private_and_special_addresses() {
        for address in [
            "0.0.0.0",
            "10.0.0.1",
            "127.0.0.1",
            "100.100.100.100",
            "169.254.169.254",
            "172.16.0.1",
            "192.168.1.1",
            "192.0.2.1",
            "198.18.0.1",
            "224.0.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
            "fe80::1",
            "2001:db8::1",
            "2002:7f00:1::1",
        ] {
            assert!(
                !is_public_ip(address.parse().unwrap()),
                "accepted {address}"
            );
        }
        for address in ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"] {
            assert!(is_public_ip(address.parse().unwrap()));
        }
        for url in [
            "file:///etc/passwd",
            "http://user:pass@example.com",
            "http://127.1",
            "http://0x7f000001",
            "http://[::ffff:127.0.0.1]/",
        ] {
            assert!(validate_url(url).is_err(), "accepted {url}");
        }
    }

    #[tokio::test]
    async fn proxy_rejects_internal_destinations() {
        let proxy = MediaProxy::start().await.unwrap();
        let client = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(&proxy.url).unwrap())
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let response = client
            .get("http://localhost:80/private")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::FORBIDDEN);
    }
}
