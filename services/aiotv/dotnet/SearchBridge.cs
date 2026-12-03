// SPDX-License-Identifier: GPL-3.0-only
using System.Text.Json;
using System.Security.Authentication;
using MediathekView.Api.External;
using MediathekView.Api.Models;
using MediathekView.Api.Models.Enums;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace Aiotv.Mediathek;

public static class SearchBridge
{
    // Inside the Node host, .NET's TLS 1.3 response reads can fail in OpenSSL.
    // MediathekViewWeb also supports TLS 1.2 with ordinary certificate validation.
    private static readonly HttpClient Http = new(new SocketsHttpHandler
    {
        SslOptions = { EnabledSslProtocols = SslProtocols.Tls12 },
    }) { Timeout = TimeSpan.FromSeconds(6) };
    private static readonly MediathekViewApiClient Client = new(
        Http,
        NullLogger<MediathekViewApiClient>.Instance,
        new ClientOptions());

    public static async Task<string> SearchAsync(string channel, string search, int size, int offset)
    {
        var query = new ApiQueryDto { Size = size, Offset = offset };
        if (channel.Length > 0)
        {
            query.Queries.Add(new QueryFieldsDto { Fields = { QueryFieldType.Channel }, Query = channel });
        }

        if (search.Length > 0)
        {
            query.Queries.Add(new QueryFieldsDto { Fields = { QueryFieldType.Title, QueryFieldType.Topic }, Query = search });
        }

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        QueryResultDto result;
        try
        {
            result = await Client.SearchAsync(query, timeout.Token).ConfigureAwait(false);
        }
        catch (Exception error) when (error.InnerException is not null)
        {
            var cause = error.GetBaseException();
            throw new InvalidOperationException($"MediathekViewWeb: {cause.GetType().Name}: {cause.Message}", error);
        }
        return JsonSerializer.Serialize(new
        {
            total = result.QueryInfo.TotalResults,
            items = result.Results.Select(item => new
            {
                id = item.Id,
                title = item.Title,
                channel = item.Channel,
                topic = item.Topic,
                description = item.Description,
                timestamp = item.Timestamp.ToUnixTimeSeconds(),
                duration = (int)item.Duration.TotalSeconds,
                videos = item.VideoUrls.Select(video => new { url = video.Url, quality = video.Quality }),
                subtitles = item.SubtitleUrls.Select(subtitle => new { url = subtitle.Url, format = subtitle.Type.ToString() }),
            }),
        });
    }

    private sealed class ClientOptions : IOptionsMonitor<MediathekViewApiClientOptions>
    {
        public MediathekViewApiClientOptions CurrentValue { get; } = new() { MaxSearchPages = 1 };
        public MediathekViewApiClientOptions Get(string? name) => CurrentValue;
        public IDisposable? OnChange(Action<MediathekViewApiClientOptions, string?> listener) => null;
    }
}
