export const portalMessages = {
  en: { portal: {
    title: 'Data tools', allTools: 'All data tools', backToTools: 'Back to tools', search: 'Search tools', category: 'Tool category', allCategories: 'All categories', favorites: 'Favorites',
    configFallback: 'Configuration is unavailable. Default tools are ready.', retrying: 'Retrying…', retryConfig: 'Retry configuration',
    loadFailed: 'The tool could not load. Your input is still here.', retryTool: 'Retry tool', refresh: 'Refresh and clear input', catalog: 'Tool list', empty: 'No tools found',
    formatOptions: 'Format options', language: 'Language', invalidSignature: 'Verification failed. Check the algorithm, key, signature and expiry.',
    unsupportedAlgorithm: 'Only HS256 and RS256 are supported', keyMismatch: 'The key type does not match the algorithm', publicKeyRequired: 'Use a public key for verification',
    rsaKeyRequired: 'RS256 requires a PEM or JWK public key', invalidHex: 'Invalid hexadecimal key', invalidBase64: 'Invalid Base64 key',
    hmacKey: '256 bit (32 byte) secret', rsaKey: 'RSA key with a modulus of at least 2048 bits', header: 'Header', payload: 'Payload',
    dateFormats: ['JS locale date string', 'ISO 8601', 'ISO 8601 UTC', 'ISO 9075', 'RFC 3339', 'RFC 7231', 'Unix timestamp (seconds)', 'Timestamp (milliseconds)', 'UTC format', 'Mongo ObjectID', 'Excel date/time', 'JS Date', 'LDAP YMD timestamp', 'Win32 FileTime / LDAP timestamp', '.NET ticks'],
    schemaParse: 'Could not parse the schema: ', schemaFetch: 'Could not load the schema: ', jsonValidation: 'JSON validation failed: ', noJsonPath: 'Unavailable in this mode',
  } },
  zh: { portal: {
    title: '数据工具', allTools: '全部数据工具', backToTools: '返回工具列表', search: '搜索工具', category: '工具分类', allCategories: '全部分类', favorites: '收藏',
    configFallback: '配置暂不可用，已使用默认工具。', retrying: '正在重试…', retryConfig: '重试配置',
    loadFailed: '工具加载失败。输入仍保留在当前页面。', retryTool: '重试工具', refresh: '刷新并清空输入', catalog: '工具列表', empty: '没有找到工具',
    formatOptions: '格式选项', language: '语言', invalidSignature: '验签失败：请检查算法、密钥、签名和有效期。',
    unsupportedAlgorithm: '仅支持 HS256 和 RS256', keyMismatch: '密钥类型与算法不匹配', publicKeyRequired: '验签请使用公钥',
    rsaKeyRequired: 'RS256 需要 PEM 或 JWK 公钥', invalidHex: '无效的十六进制密钥', invalidBase64: '无效的 Base64 密钥',
    hmacKey: '256 位（32 字节）密钥', rsaKey: '模数长度至少 2048 位的 RSA 密钥', header: '头部', payload: '载荷',
    dateFormats: ['JS 本地日期', 'ISO 8601', 'ISO 8601 UTC', 'ISO 9075', 'RFC 3339', 'RFC 7231', 'Unix 时间戳（秒）', '时间戳（毫秒）', 'UTC 格式', 'Mongo ObjectID', 'Excel 日期与时间', 'JS Date', 'LDAP YMD 时间戳', 'Win32 FileTime / LDAP 时间戳', '.NET ticks'],
    schemaParse: 'Schema 解析失败：', schemaFetch: 'Schema 加载失败：', jsonValidation: 'JSON 校验失败：', noJsonPath: '当前模式不支持',
  } },
};
