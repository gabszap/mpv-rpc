const HISTORY_LOOKAHEAD = 10;

function selectFollowingEpisodes(episodes, content, limit, watched) {
    const { season, episode, streamId } = content;
    const following = episodes.filter((candidate) => {
        if (candidate.season == null || candidate.episode == null) return false;
        return candidate.season > season || (candidate.season === season && candidate.episode > episode);
    });
    following.sort((a, b) => a.season - b.season || a.episode - b.episode);
    if (!watched) return following.slice(0, limit);

    const seen = new Set();
    const unwatched = following.filter((candidate) => {
        const videoId = `${streamId}:${candidate.season}:${candidate.episode}`;
        if (seen.has(videoId) || watched.has(videoId)) return false;
        seen.add(videoId);
        return true;
    });
    return unwatched.slice(0, limit + HISTORY_LOOKAHEAD);
}

module.exports = { HISTORY_LOOKAHEAD, selectFollowingEpisodes };
